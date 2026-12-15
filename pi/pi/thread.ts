import { randomUUID } from "node:crypto";
import { access, open } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { producerId } from "../../core/ids.ts";
import type { OpId, ProducerId, ThreadId, WorktreeRef } from "../../core/ids.ts";
import { isNonEmptyString, isRecord } from "../../core/json.ts";
import type { DeltaCli, RecordedStopReason } from "../../core/runtime/cli.ts";
import type { Session, SessionThreadEvent } from "../../core/session.ts";
import { boundThreadId, joinedCheckouts, pendingShutdown, threadUrlOf } from "../../core/thread.ts";
import type {
  CommandError,
  Effect,
  RemoteMessage,
  SavedThreadState,
  StepResult,
  ThreadEvent,
} from "../../core/thread.ts";
import { discoverCheckout, findOrCreateWorktreeRef, mountWorktree } from "./checkout.ts";
import type { ChildCheckout, ParentCheckout } from "./checkout.ts";
import { startCliStream } from "./cli-stream.ts";
import { remoteDeliveryKey, remoteMessageEntry, remoteMessageKeys } from "./remote.ts";
import { readSessionState, tryLockSession } from "./session-state.ts";
import { chooseDestination } from "./sharing.ts";
import { advanceCursor, readTurnEntry, sequenceEntries, translateEntries, TURN_ENTRY } from "./transcript.ts";
import type { TranscriptOptions, TurnEntry } from "./transcript.ts";
import { copyThreadLink, createStatusBarComponent, notify, notifyNotice, renderStatusBar } from "./ui.ts";
import type { StatusBarComponent } from "./ui.ts";

const INITIAL_MOUNT_WAIT_MS = 2_000;
const RELEASE_REQUEST_MS = 750;

type ThreadView = "hidden" | "history" | "live";

type BranchThreadOptions = {
  updateAvailable: () => boolean;
  retryingAgents: () => string[];
  subagent: boolean;
  parents?: readonly ParentCheckout[];
  producerId: ProducerId;
  session: Session;
  entries: (ctx: ExtensionContext) => readonly SessionEntry[] | null;
  progressed: (becameActive: boolean, ctx: ExtensionContext, destinationChanged: boolean) => void;
  confirmShare: (ctx: ExtensionContext, signal: AbortSignal, confirmed: boolean) => Promise<boolean>;
  scheduleSave: (ctx: ExtensionContext) => void;
  flushSave: () => Promise<boolean>;
};

export async function prepareJoinedResume(
  cli: DeltaCli,
  targetSessionFile: string,
  ctx: ExtensionContext,
): Promise<void> {
  const header = await readSessionHeader(targetSessionFile);
  if (header === null) return;

  try {
    await access(header.cwd);
    return;
  } catch {
    // Delta removes temporary joined checkouts after exit; remount before Pi validates cwd.
  }

  const root = producerId(header.id);
  try {
    const lock = await tryLockSession(root);
    if (lock === null) {
      notify("Close the other Pi window before restoring this session's checkout.", "warning", ctx);
      return;
    }

    const controller = new AbortController();
    try {
      const saved = (await readSessionState(root))?.root;
      if (saved?.mode !== "joined" || saved.tag !== "active") return;

      const result = await cli.mountThread(
        saved.threadId,
        saved.owner,
        { join: false },
        startCliStream,
        controller.signal,
      );
      if (!result.ok) throw new Error(result.error.reason);
    } finally {
      controller.abort();
      await lock.close();
    }
  } catch (error: unknown) {
    notify(`Couldn't restore the joined checkout before resuming (${errorMessage(error)}).`, "warning", ctx);
  }
}

export class DeltaPiThread {
  #cli: DeltaCli;
  #pi: ExtensionAPI;
  #liveTurnId: string | null = null;
  #editCaptures = new Map<string, ThreadId>();
  #pendingAgents = new Map<string, string[]>();
  #remoteKeys: Set<string>;
  #announcedUrl: string | null = null;
  #pendingContext: { text: string; url?: string }[] = [];
  #pendingRemote = new Map<string, RemoteMessage>();
  #handles = new Map<OpId, () => void>();
  #statusBar: StatusBarComponent | null = null;
  #initialMountReady: Promise<void> | null = null;
  #checkout?: ChildCheckout;
  #onProgress = new Set<() => void>();
  #closed = false;
  #view: ThreadView = "hidden";
  #branch: BranchThreadOptions;

  constructor(cli: DeltaCli, pi: ExtensionAPI, ctx: ExtensionContext, branch: BranchThreadOptions) {
    this.#cli = cli;
    this.#pi = pi;
    this.#branch = branch;
    const entries = branch.entries(ctx) ?? [];
    this.#remoteKeys = remoteMessageKeys(entries);
    const connection = entries.findLast(
      (entry) => entry.type === "custom_message" && entry.customType === "delta-connected",
    );
    if (connection?.type === "custom_message" && typeof connection.details === "string") {
      this.#announcedUrl = connection.details;
    }
  }

  async runRestoredEffects(effects: StepResult, ctx: ExtensionContext): Promise<void> {
    // The old Pi run cannot finish a turn after this session is reopened.
    const entries = this.#branch.entries(ctx) ?? [];
    const last = entries.findLast((entry) => readTurnEntry(entry) !== null);
    const turn = last === undefined ? null : readTurnEntry(last);
    if (turn?.tag === "start" && entries.at(-1)?.id === ctx.sessionManager.getLeafId()) {
      this.#writeTurn({ tag: "finish", id: turn.id, stopReason: null }, ctx);
    }

    this.run(effects, ctx);
    if (this.#initialMountReady !== null) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.#initialMountReady,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, INITIAL_MOUNT_WAIT_MS);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
    }
  }

  get #state() {
    return this.#branch.session.threadState(this.#branch.producerId);
  }

  savedState(): SavedThreadState | null {
    return this.#branch.session.savedThreadState(this.#branch.producerId);
  }

  get acceptsMessages(): boolean {
    return this.#view === "live";
  }

  setView(view: ThreadView, ctx: ExtensionContext): void {
    if (this.#view === view) return;

    this.#view = view;
    if (view === "hidden") {
      this.#statusBar = null;
    } else {
      this.refreshStatus(ctx);
      this.#announceConnection(ctx);
      this.flushContext(ctx);
      this.#deliverPendingRemote(ctx);
    }
  }

  startTurn(ctx: ExtensionContext): void {
    if (this.#closed || this.#liveTurnId !== null || this.#state.tag !== "active") return;
    const id = randomUUID();
    if (this.#writeTurn({ tag: "start", id }, ctx)) {
      this.#liveTurnId = id;
      this.dispatch({ tag: "check_messages" }, ctx);
    }
  }

  finishTurn(aborted: boolean, ctx: ExtensionContext): void {
    this.#endTurn(aborted, ctx);
    this.dispatch({ tag: "check_messages" }, ctx);
  }

  #endTurn(aborted: boolean, ctx: ExtensionContext): void {
    this.#stopEditCaptures();
    this.#pendingAgents.clear();

    const id = this.#liveTurnId;
    if (id !== null) {
      this.#liveTurnId = null;
      this.#writeTurn(
        {
          tag: "finish",
          id,
          stopReason: aborted ? "cancelled" : recordedStopReason(this.#branch.entries(ctx) ?? [], id),
        },
        ctx,
      );
    }
  }

  startEditCapture(call: string, tool: string): void {
    if ((tool !== "bash" && tool !== "edit" && tool !== "write") || this.#liveTurnId === null) return;
    const state = this.#state;
    if (state.tag !== "active" || state.thread.tag !== "ready") return;
    const { mounts, threadId } = state.thread;
    const mounted =
      Object.values(mounts.checkouts).some((checkout) => checkout.tag === "mounted") ||
      (mounts.tag === "thread" && mounts.state.tag === "mounted" && mounts.state.worktrees.length > 0);
    if (!mounted || this.#editCaptures.has(call)) return;

    this.#editCaptures.set(call, threadId);
    this.#captureEdits(threadId, call, "start");
  }

  stopEditCapture(call: string): void {
    const thread = this.#editCaptures.get(call);
    if (thread === undefined) return;

    this.#editCaptures.delete(call);
    this.#captureEdits(thread, call, "stop");
  }

  #stopEditCaptures(): void {
    for (const call of this.#editCaptures.keys()) {
      this.stopEditCapture(call);
    }
  }

  #captureEdits(thread: ThreadId, call: string, tag: "start" | "stop"): void {
    // Delta pairs timestamped boundaries even if the stop command arrives first.
    void this.#cli.captureEdits(thread, this.#branch.producerId, call, { tag, at: Date.now() }).catch(() => {});
  }

  #writeTurn(entry: TurnEntry, ctx: ExtensionContext): boolean {
    try {
      this.#pi.appendEntry(TURN_ENTRY, entry);
      return true;
    } catch (error: unknown) {
      notify(`Couldn't save Delta's turn marker: ${errorMessage(error)}`, "warning", ctx);
      return false;
    }
  }

  planShare(explicitDestination: boolean): ReturnType<Session["planShare"]> {
    return this.#branch.session.planShare(this.#branch.producerId, explicitDestination);
  }

  threadLink(): ReturnType<Session["threadLink"]> {
    return this.#branch.session.threadLink(this.#branch.producerId);
  }

  joinedThread(): { threadId: ThreadId; url: string | null } | null {
    const state = this.#state;
    if (state.tag === "paused" && state.mode === "joined") {
      return { threadId: state.threadId, url: state.url };
    }
    if (state.tag === "active" && state.thread.tag === "ready" && state.thread.mounts.tag === "thread") {
      return { threadId: state.thread.threadId, url: state.thread.url };
    }
    return null;
  }

  checkouts(): { directory: string; name?: string }[] {
    const current = this.#state;
    const state = current.tag === "choosing_destination" ? current.previous : current;
    if (state.tag === "unbound") return [];
    const source = state.tag === "paused" ? state : state.thread.tag === "ready" ? state.thread.mounts : state.thread;
    const local = Object.keys(source.checkouts).map((directory) => ({ directory }));
    return source.tag === "thread" ? [...local, ...joinedCheckouts(source)] : local;
  }

  checkoutDirectory(reference: WorktreeRef): string | null {
    const state = this.#state;
    if (this.#closed || state.tag !== "active" || state.thread.tag !== "ready") return null;

    const { mounts, watch } = state.thread;
    if (watch.tag === "live" && watch.worktrees !== null && !watch.worktrees.includes(reference)) return null;

    const directories = Object.entries(mounts.checkouts).flatMap(([directory, checkout]) =>
      checkout.tag === "mounted" && checkout.reference === reference ? [directory] : [],
    );
    for (const checkout of joinedCheckouts(mounts)) {
      if (checkout.reference === reference) {
        directories.push(checkout.directory);
      }
    }
    return directories.length === 1 ? directories[0]! : null;
  }

  dispatch(event: SessionThreadEvent, ctx: ExtensionContext): void {
    if (this.#closed) return;

    const mayAdvance =
      event.tag === "pause" ||
      event.tag === "create_thread_result" ||
      event.tag === "record_messages_result" ||
      event.tag === "resume" ||
      event.tag === "share" ||
      event.tag === "choose_destination_result";
    const before = mayAdvance ? this.savedState() : null;
    const result = this.#branch.session.stepThread(this.#branch.producerId, event);
    if (result === undefined) return;

    this.run(result, ctx);
    if (event.tag === "thread_watch_update" && event.update.tag === "url") {
      this.#announceConnection(ctx);
    }
    if (mayAdvance) {
      const after = this.savedState();
      const becameActive = before?.tag !== "active" && after?.tag === "active";
      const destinationChanged = before?.tag !== after?.tag || boundThreadId(before) !== boundThreadId(after);
      if (destinationChanged || before?.cursor.entryId !== after?.cursor.entryId) {
        this.#branch.progressed(becameActive, ctx, destinationChanged);
      }
    }
  }

  run({ effects, notices }: StepResult, ctx: ExtensionContext): void {
    if (this.#closed) return;

    this.#branch.scheduleSave(ctx);
    for (const check of this.#onProgress) {
      check();
    }
    this.refreshStatus(ctx);

    for (const notice of notices) {
      notifyNotice(notice, ctx, this.#branch.subagent);
      if (notice.tag !== "sync_paused" && notice.tag !== "sync_resuming") continue;
      if (!this.acceptsMessages || !boundThreadId(this.savedState())) continue;
      const action = notice.tag === "sync_paused" ? "paused" : "resumed";
      this.#sendContext(`The user ${action} synchronization with Delta.`, ctx);
    }

    void this.#runEffects(effects, ctx);
  }

  #announceConnection(ctx: ExtensionContext): void {
    if (!this.acceptsMessages || this.#state.tag !== "active") return;
    const url = threadUrlOf(this.#state);
    if (!url || url === this.#announcedUrl) return;
    this.#announcedUrl = url;
    const action = this.savedState()?.mode === "joined" ? "joined" : "is now connected to";
    this.#sendContext(`This Pi session ${action} the Delta thread: ${url}`, ctx, url);
  }

  #sendContext(text: string, ctx: ExtensionContext, url?: string): void {
    this.#pendingContext.push({ text, url });
    this.flushContext(ctx);
  }

  flushContext(ctx: ExtensionContext): void {
    // Even triggerTurn: false can put a notice after a tool result but before
    // the next model request. Wait for agent_settled, not just turn_end.
    if (!this.acceptsMessages || !ctx.isIdle()) return;
    for (const { text, url } of this.#pendingContext.splice(0)) {
      try {
        this.#pi.sendMessage(
          {
            customType: url ? "delta-connected" : "delta-sync",
            content: `[Delta] ${text}`,
            display: false,
            details: url,
          },
          { triggerTurn: false },
        );
      } catch (error: unknown) {
        notify(`Couldn't deliver Delta context (${errorMessage(error)}).`, "warning", ctx);
      }
    }
  }

  // Give a resumed child's first model request the existing conversation.
  waitForSnapshot(): Promise<void> {
    return this.#waitWhile(() => {
      const state = this.#state;
      return state.tag === "active" && state.thread.tag === "ready" && state.thread.watch.tag === "connecting";
    }, 1_500);
  }

  flushChildTurn(deadline: number): Promise<void> {
    // Leave at least one second of Pi's shutdown budget for local capture.
    const remaining = Math.max(0, deadline - performance.now() - 1000);
    return this.#waitWhile(
      () => pendingShutdown(this.#state) !== null,
      pendingShutdown(this.#state) === "checkout" ? remaining : Math.min(remaining, 750),
    );
  }

  #waitWhile(pending: () => boolean, timeout: number): Promise<void> {
    if (!pending()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#onProgress.delete(check);
        resolve();
      };
      const check = () => {
        if (!pending()) {
          done();
        }
      };
      const timer = setTimeout(done, timeout);
      this.#onProgress.add(check);
    });
  }

  async close(ctx: ExtensionContext, deadline?: number): Promise<void> {
    if (this.#closed) return;

    this.#closed = true;
    this.#stopEditCaptures();

    try {
      const result = this.#branch.session.stepThread(this.#branch.producerId, { tag: "close" });
      if (result !== undefined) {
        for (const notice of result.notices) {
          notifyNotice(notice, ctx);
        }
        await this.#runEffects(result.effects, ctx, deadline);
      }
    } finally {
      for (const cancel of this.#handles.values()) {
        cancel();
      }
      this.#handles.clear();

      this.#statusBar = null;
      if (this.#view !== "hidden") {
        ctx.ui.setWidget("delta", undefined);
      }
    }
  }

  setPendingAgents(call: string, agents: string[], ctx: ExtensionContext): void {
    if (agents.length === 0) {
      if (!this.#pendingAgents.delete(call)) return;
    } else {
      const prior = this.#pendingAgents.get(call);
      if (prior?.length === agents.length && prior.every((name, i) => name === agents[i])) return;
      this.#pendingAgents.set(call, agents);
    }
    this.refreshStatus(ctx);
  }

  refreshStatus(ctx: ExtensionContext): void {
    if (this.#view === "hidden") return;

    const state = this.#state;
    if (state.tag === "unbound") {
      this.#statusBar = null;
      ctx.ui.setWidget("delta", undefined);
      return;
    }

    const options = {
      updateAvailable: this.#branch.updateAvailable(),
      browsingHistory: this.#view === "history",
      pendingAgents: [...this.#pendingAgents.values()].flat(),
      subagent: this.#branch.subagent,
      retryingAgents: this.#branch.retryingAgents(),
    };
    if (this.#statusBar !== null) {
      this.#statusBar.update(state, options);
      return;
    }

    let mounted: StatusBarComponent | null = null;
    ctx.ui.setWidget(
      "delta",
      (tui, theme) => {
        mounted = createStatusBarComponent(state, tui, theme, {
          ...options,
          copyLink: (url) => copyThreadLink(url, ctx),
        });
        return mounted;
      },
      { placement: "aboveEditor" },
    );

    if (mounted !== null) {
      this.#statusBar = mounted;
      return;
    }

    // RPC mode ignores widget factories, so fall back to plain lines.
    ctx.ui.setWidget("delta", renderStatusBar(state, ctx.ui.theme, { showUrl: true, ...options }), {
      placement: "aboveEditor",
    });
  }

  #runEffects(effects: Effect[], ctx: ExtensionContext, deadline?: number): Promise<void> | undefined {
    let release: Promise<void> | undefined;
    for (const effect of effects) {
      switch (effect.tag) {
        case "choose_destination": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => controller.abort());
          const { signal } = controller;
          void chooseDestination(effect, this.#cli, ctx, signal)
            .then(async (result) => {
              if (!result.ok || result.value === null) return result;
              signal.throwIfAborted();
              return (await this.#branch.confirmShare(ctx, signal, effect.confirmed))
                ? result
                : { ok: true as const, value: null };
            })
            .catch((error: unknown) => ({ ok: false as const, error: errorMessage(error) }))
            .then((result) => {
              this.#handles.delete(effect.opId);
              this.dispatch({ tag: "choose_destination_result", opId: effect.opId, result }, ctx);
            });
          break;
        }

        case "invite": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => controller.abort());
          void this.#cli
            .invite(effect.threadId, effect.emails, controller.signal)
            .catch((error: unknown) => ({ ok: false as const, error: processFailure(error) }))
            .then((result) => {
              this.#handles.delete(effect.opId);
              this.dispatch({ tag: "invite_result", opId: effect.opId, result }, ctx);
            });
          break;
        }

        case "create_thread": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => controller.abort());

          void (async () => {
            if (!(await this.#branch.flushSave())) throw new Error("Pi couldn't save the Delta thread intent.");
            controller.signal.throwIfAborted();
            return this.#cli.createThread(effect.producerId, effect.origin, controller.signal);
          })()
            .catch((error: unknown) => ({ ok: false as const, error: processFailure(error) }))
            .then((result) => {
              this.#handles.delete(effect.opId);
              if (this.#closed || controller.signal.aborted) return;

              this.dispatch({ tag: "create_thread_result", opId: effect.opId, result }, ctx);
            });
          break;
        }

        case "record_messages": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => controller.abort());

          void this.#recordMessages(effect, ctx, controller.signal).then((outcome) => {
            this.#handles.delete(effect.opId);
            this.dispatch({ tag: "record_messages_result", opId: effect.opId, ...outcome }, ctx);
          });
          break;
        }

        case "end_turn_recording":
          this.#endTurn(true, ctx);
          break;

        case "finish_recorded_turn": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => controller.abort());
          // Resume replays this prefix from the saved cursor; Delta deduplicates it.
          void this.#recordMessages(effect, ctx, controller.signal).then(({ result }) => {
            this.#handles.delete(effect.opId);
            if (!result.ok && !this.#closed && this.#state.tag === "paused") {
              notify(`Delta may still show Pi running: ${result.error.reason}`, "warning", ctx);
            }
          });
          break;
        }

        case "abort_turn":
          if (this.#liveTurnId === effect.id && !ctx.signal?.aborted) {
            ctx.abort();
            notify("Turn stopped from Delta.", "info", ctx);
          }
          break;

        case "discover_checkout": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => controller.abort());
          void discoverCheckout(ctx, this.#branch.parents, controller.signal).then((result) => {
            this.#handles.delete(effect.opId);
            if (controller.signal.aborted || this.#closed) return;
            this.#checkout = result.ok ? (result.value ?? undefined) : undefined;
            this.dispatch(
              {
                tag: "discover_checkout_result",
                opId: effect.opId,
                result: result.ok
                  ? {
                      ok: true,
                      value: result.value && { directory: result.value.directory, shared: !!result.value.shared },
                    }
                  : result,
              },
              ctx,
            );
          });
          break;
        }

        case "release_checkout": {
          const remaining = deadline === undefined ? 1000 : Math.max(0, Math.ceil(deadline - performance.now()));
          release = this.#cli
            .releaseCheckout(effect.leaseId, AbortSignal.timeout(remaining))
            .catch(checkoutProcessFailure)
            .then((result) => {
              const step = this.#branch.session.stepThread(this.#branch.producerId, {
                tag: "release_checkout_result",
                opId: effect.opId,
                result,
              });
              for (const notice of step?.notices ?? []) {
                notifyNotice(notice, ctx);
              }
            });
          break;
        }

        case "connect_checkout":
          void this.#connectCheckout(effect, ctx);
          break;

        case "detach_checkout":
          void this.#detachCheckout(effect, ctx);
          break;

        case "mount_thread":
          void this.#mountThread(effect, ctx);
          break;

        case "release_thread_checkouts":
          release = releaseJoinedCheckouts(this.#cli, effect.threadId, effect.owner, ctx);
          break;

        case "watch_thread": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => {
            controller.abort();
            this.#pendingRemote.clear();
          });
          void this.#cli
            .watchThread(
              effect.threadId,
              effect.producerId,
              startCliStream,
              controller.signal,
              (update) => {
                this.dispatch({ tag: "thread_watch_update", opId: effect.opId, update }, ctx);
              },
              effect.forkedFrom,
            )
            .catch(processFailure)
            .then((error) => {
              this.#handles.delete(effect.opId);
              if (!controller.signal.aborted) {
                this.#pendingRemote.clear();
                this.dispatch({ tag: "thread_watch_ended", opId: effect.opId, error }, ctx);
              }
            });
          break;
        }

        case "deliver_remote_message": {
          const { message } = effect;
          const key = remoteDeliveryKey(message);
          if (this.#remoteKeys.has(key)) break;

          this.#pendingRemote.set(key, message);
          this.#deliverPendingRemote(ctx);
          break;
        }

        case "schedule_timer": {
          const delayMs = Math.max(0, effect.at - Date.now());
          const timer = setTimeout(() => {
            this.#handles.delete(effect.opId);
            if (this.#closed) return;

            this.dispatch(effect.event, ctx);
          }, delayMs);

          // Avoid keeping Node alive if Pi exits without firing session_shutdown.
          timer.unref();
          this.#handles.set(effect.opId, () => clearTimeout(timer));
          break;
        }

        case "cancel": {
          const cancel = this.#handles.get(effect.opId);
          if (cancel !== undefined) {
            this.#handles.delete(effect.opId);
            cancel();
          }
          break;
        }
      }
    }
    return release;
  }

  #deliverPendingRemote(ctx: ExtensionContext): void {
    if (!this.acceptsMessages) return;

    for (const [key, message] of this.#pendingRemote) {
      const context =
        message.tag === "comment" && message.chain !== null && message.chain !== message.id
          ? { branch: ctx.sessionManager.getBranch(), idle: ctx.isIdle() }
          : undefined;
      const entry = remoteMessageEntry(message, context);

      try {
        this.#pi.sendMessage(entry, { triggerTurn: false });
        this.#remoteKeys.add(key);
        this.#pendingRemote.delete(key);
      } catch (error: unknown) {
        notify(`Couldn't deliver a message from Delta (${errorMessage(error)}).`, "warning", ctx);
        return;
      }
    }
  }

  async #connectCheckout(effect: Extract<Effect, { tag: "connect_checkout" }>, ctx: ExtensionContext): Promise<void> {
    const {
      opId,
      checkout: { directory, reference },
    } = effect;
    const controller = new AbortController();
    const { signal } = controller;
    this.#handles.set(opId, () => controller.abort());
    try {
      if (reference === null) {
        const result = await findOrCreateWorktreeRef(this.#cli, effect, ctx, signal, this.#checkout).catch(
          checkoutProcessFailure,
        );
        this.dispatch({ tag: "connect_checkout_result", directory, opId, result }, ctx);
        return;
      }

      // Keep the new reference on disk before a mount can bind the checkout to it.
      const saved = await this.#branch.flushSave();
      if (signal.aborted) return;
      const result = saved
        ? await mountWorktree(
            this.#cli,
            effect,
            reference,
            ctx,
            signal,
            this.#checkout,
            (leaseId) => {
              this.dispatch({ tag: "checkout_lease", directory, opId, leaseId }, ctx);
            },
            () => this.#closed,
          ).catch(checkoutProcessFailure)
        : {
            ok: false as const,
            error: { code: "checkout_not_saved", reason: "Pi couldn't save the checkout reference.", retryable: true },
          };
      this.dispatch(
        {
          tag: "connect_checkout_result",
          directory,
          opId,
          result: result.ok ? { ok: true, value: result.value.reference } : result,
        },
        ctx,
      );
      if (result.ok) {
        this.dispatch({ tag: "checkout_mount_ended", directory, opId, error: await result.value.ended }, ctx);
      }
    } finally {
      this.#handles.delete(opId);
      controller.abort();
    }
  }

  async #detachCheckout(effect: Extract<Effect, { tag: "detach_checkout" }>, ctx: ExtensionContext): Promise<void> {
    const { opId, directory, threadId, reference } = effect;
    const controller = new AbortController();
    const { signal } = controller;
    this.#handles.set(opId, () => controller.abort());
    try {
      // A restart must retry detach, not reattach the worktree if its receipt was lost.
      const saved = await this.#branch.flushSave();
      if (signal.aborted) return;
      const result = saved
        ? await this.#cli.detachWorktree(threadId, reference, signal).catch(checkoutProcessFailure)
        : {
            ok: false as const,
            error: { code: "checkout_not_saved", reason: "Pi couldn't save the detach request.", retryable: false },
          };
      this.dispatch({ tag: "detach_checkout_result", directory, opId, result }, ctx);
    } finally {
      this.#handles.delete(opId);
    }
  }

  async #mountThread(effect: Extract<Effect, { tag: "mount_thread" }>, ctx: ExtensionContext): Promise<void> {
    const { opId, threadId, owner } = effect;
    const controller = new AbortController();
    this.#handles.set(opId, () => controller.abort());
    let resolveReady!: () => void;
    if (this.#initialMountReady === null) {
      this.#initialMountReady = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });
    } else {
      resolveReady = () => {};
    }

    try {
      const result = await this.#cli
        .mountThread(threadId, owner, { join: false }, startCliStream, controller.signal)
        .catch(checkoutProcessFailure);
      resolveReady();
      this.dispatch(
        {
          tag: "mount_thread_result",
          opId,
          result: result.ok ? { ok: true, value: result.value.worktrees } : result,
        },
        ctx,
      );
      if (result.ok) {
        this.dispatch({ tag: "thread_mount_ended", opId, error: await result.value.ended }, ctx);
      }
    } finally {
      resolveReady();
      this.#handles.delete(opId);
      controller.abort();
    }
  }

  async #recordMessages(
    effect: Extract<Effect, { tag: "record_messages" | "finish_recorded_turn" }>,
    ctx: ExtensionContext,
    signal: AbortSignal,
  ): Promise<RecordingPass> {
    const cursor = effect.cursor;
    try {
      const entries = this.#branch.entries(ctx);
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) {
        return {
          cursor,
          needsAnotherPass: false,
          result: {
            ok: false,
            error: { code: "session_not_saved", retryable: false, reason: "Pi session history is not saved" },
          },
        };
      }

      if (cursor.turn?.sequence === cursor.sequence) {
        // A crash or retry must not change the meaning of this sequence.
        if (!(await this.#branch.flushSave())) {
          return {
            cursor,
            needsAnotherPass: false,
            result: {
              ok: false,
              error: { code: "session_not_saved", retryable: true, reason: "Pi couldn't save the Delta turn claim" },
            },
          };
        }
      }
      // Pi buffers entries until the first message has been saved on disk.
      if (cursor.entryId === null) {
        try {
          await access(sessionFile);
        } catch {
          return { cursor, needsAnotherPass: false, result: { ok: true, value: undefined } };
        }
      }
      if (signal.aborted) return { cursor, needsAnotherPass: false, result: { ok: true, value: undefined } };

      const state = this.savedState();
      const titleFromPrompt = state?.mode === "shared" && state.origin?.tag === "root";
      return await appendEntries(this.#cli, effect, entries, ctx.cwd, signal, {
        liveTurnId: effect.tag === "record_messages" ? this.#liveTurnId : null,
        titleFromPrompt,
        subagent: state?.mode === "shared" && state.origin?.tag === "subagent" ? state.origin.name : undefined,
      });
    } catch (error: unknown) {
      return {
        cursor,
        needsAnotherPass: false,
        result: { ok: false, error: { code: null, retryable: true, reason: errorMessage(error) } },
      };
    }
  }
}

type RecordingPass = Omit<Extract<ThreadEvent, { tag: "record_messages_result" }>, "tag" | "opId">;

async function appendEntries(
  cli: DeltaCli,
  effect: Pick<Extract<Effect, { tag: "record_messages" }>, "threadId" | "producerId" | "cursor"> & {
    tag: "record_messages" | "finish_recorded_turn" | "history";
  },
  entries: readonly SessionEntry[] | null,
  cwd: string,
  signal: AbortSignal,
  options: TranscriptOptions & { liveTurnId?: string | null },
): Promise<RecordingPass> {
  const { cursor, threadId, producerId } = effect;
  const start =
    cursor.entryId === null ? 0 : (entries?.findLastIndex((entry) => entry.id === cursor.entryId) ?? -1) + 1;
  if (!entries || (cursor.entryId !== null && start === 0)) {
    return {
      cursor,
      needsAnotherPass: false,
      result: {
        ok: false,
        error: { code: "history_missing", retryable: false, reason: "saved message is missing from this Pi branch" },
      },
    };
  }
  if (effect.tag === "finish_recorded_turn") {
    // Include only entries saved before pause, never later local prompts.
    const finish = entries.findIndex((entry, index) => {
      const turn = readTurnEntry(entry);
      return index >= start && turn?.tag === "finish" && turn.id === cursor.turn?.id;
    });
    if (finish < 0) return { cursor, needsAnotherPass: false, result: { ok: true, value: undefined } };
    entries = entries.slice(0, finish + 1);
  }
  const translated = translateEntries(entries, start, cwd, options);
  const { records, claim, needsAnotherPass } = sequenceEntries(translated, cursor, options.liveTurnId);
  if (claim !== undefined) return { cursor: claim, needsAnotherPass, result: { ok: true, value: undefined } };
  if (!records.length) return { cursor, needsAnotherPass, result: { ok: true, value: undefined } };
  // Pause can race the start receipt. Send only the suffix: Delta serializes
  // appends per producer and rejects a gap if the start never landed.
  const first = records[0]!.update;
  const skipStart =
    effect.tag === "finish_recorded_turn" && first.sessionUpdate === "state_update" && first.state === "running";
  const batch = skipStart ? records.slice(1) : records;
  const { acknowledged, fencedTurns, error } = await cli.appendRecords(threadId, producerId, batch, signal);
  if (skipStart && acknowledged === 0 && error?.code === "sequence_gap") {
    return { cursor, needsAnotherPass: false, result: { ok: true, value: undefined } };
  }
  return {
    cursor: advanceCursor(cursor, batch, acknowledged),
    needsAnotherPass,
    fencedTurns,
    result: error === null ? { ok: true, value: undefined } : { ok: false, error },
  };
}

/** A completed child has no live hooks, mounts or watch. Never start a turn just to import history. */
export async function recordHistory(
  cli: DeltaCli,
  state: Extract<SavedThreadState, { tag: "active"; mode: "shared" }>,
  entries: readonly SessionEntry[],
  cwd: string,
  signal: AbortSignal,
  save: (wakeChildren: boolean) => Promise<void>,
) {
  const { producerId, origin } = state;
  if (state.binding.tag === "pending") {
    const created = await cli.createThread(producerId, origin, signal);
    if (!created.ok) return created.error;
    state.binding = { tag: "accepted", threadId: created.value, url: null };
    await save(true);
  }
  for (;;) {
    signal.throwIfAborted();
    const pass = await appendEntries(
      cli,
      { tag: "history", producerId, threadId: state.binding.threadId, cursor: state.cursor },
      entries,
      cwd,
      signal,
      { subagent: origin.tag === "subagent" ? origin.name : undefined },
    );
    if (pass.cursor !== state.cursor) {
      state.cursor = pass.cursor;
      await save(false);
    }
    if (!pass.result.ok) return pass.result.error;
    if (!pass.needsAnotherPass) return;
  }
}

export async function readSessionHeader(
  path: string,
  strict = false,
): Promise<{ id: string; cwd: string; parentSession?: string } | null> {
  let handle;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(16 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const firstLine = buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0];
    if (!firstLine) return null;

    const header: unknown = JSON.parse(firstLine);
    if (isRecord(header) && header.type === "session" && isNonEmptyString(header.id) && isNonEmptyString(header.cwd)) {
      return {
        id: header.id,
        cwd: header.cwd,
        parentSession: isNonEmptyString(header.parentSession) ? header.parentSession : undefined,
      };
    }
    return null;
  } catch (error) {
    if (strict && !(error instanceof SyntaxError)) throw error;
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function recordedStopReason(entries: readonly SessionEntry[], id: string): RecordedStopReason | null {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (readTurnEntry(entry)?.id === id) break;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    switch (entry.message.stopReason) {
      case "stop":
        return "end_turn";
      case "aborted":
        return "cancelled";
      case "error":
        return "error";
      case "length":
        return "max_tokens";
      case "toolUse":
      case "deferred":
      case "pending":
        return null;
    }
  }
  return null;
}

function processFailure(error: unknown): CommandError {
  return { code: null, reason: errorMessage(error), retryable: true };
}

export async function releaseJoinedCheckouts(
  cli: DeltaCli,
  threadId: ThreadId,
  owner: string,
  ctx: ExtensionContext,
): Promise<void> {
  const result = await cli
    .releaseThreadCheckouts(threadId, owner, AbortSignal.timeout(RELEASE_REQUEST_MS))
    .catch(checkoutProcessFailure);
  if (!result.ok) {
    notify(`Couldn't schedule joined checkout cleanup (${result.error.reason}).`, "warning", ctx);
  }
}

function checkoutProcessFailure(error: unknown) {
  return { ok: false as const, error: processFailure(error) };
}
