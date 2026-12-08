import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OpId } from "../core/ids.ts";
import type { DeltaCli } from "../core/runtime/cli.ts";
import { Session } from "../core/session.ts";
import type { CommandError, Effect, SavedSessionState, SessionEvent } from "../core/session.ts";
import { findOrCreateWorktreeRef, mountWorktree } from "./checkout.ts";
import { startCliStream } from "./cli-stream.ts";
import { remoteMessageEntry, remoteMessageKeys } from "./remote.ts";
import { advanceCursor, sequenceEntries, translateEntries } from "./transcript.ts";
import { createStatusBarComponent, notify, notifyNotice, renderStatusBar } from "./ui.ts";
import type { StatusBarComponent } from "./ui.ts";

export class DeltaPiSession {
  #session: Session;
  #cli: DeltaCli;
  #statePath: string;
  #sendMessage: ExtensionAPI["sendMessage"];
  #remoteKeys: Set<string>;
  #handles = new Map<OpId, () => void>();
  #statusBar: StatusBarComponent | null = null;
  #pendingSave: { state: SavedSessionState; ctx: ExtensionContext } | null = null;
  #saving: Promise<void> | null = null;
  #lastSaveSucceeded = true;
  #closed = false;

  private constructor(
    session: Session,
    cli: DeltaCli,
    statePath: string,
    sendMessage: ExtensionAPI["sendMessage"],
    remoteKeys: Set<string>,
  ) {
    this.#session = session;
    this.#cli = cli;
    this.#statePath = statePath;
    this.#sendMessage = sendMessage;
    this.#remoteKeys = remoteKeys;
  }

  static async start(
    cli: DeltaCli,
    sendMessage: ExtensionAPI["sendMessage"],
    ctx: ExtensionContext,
  ): Promise<DeltaPiSession> {
    // TODO: Acquire an adapter-owned per-session lock so two Pi processes on the same session file can't write to Delta concurrently.
    // TODO: Detect Delta-managed checkouts on startup and offer to continue the session as a subthread.
    const clock = { now: () => Date.now() };
    const statePath = sessionStatePath(ctx.sessionManager.getSessionId());
    const restored = await restoreSession(statePath, clock, ctx);

    const keys = remoteMessageKeys(ctx.sessionManager.getEntries());
    const instance = new DeltaPiSession(restored?.session ?? new Session(clock), cli, statePath, sendMessage, keys);
    instance.#updateStatusBar(ctx);

    if (restored !== null) {
      instance.#runEffects(restored.effects, ctx);
    }

    return instance;
  }

  planShare(explicitDestination: boolean): ReturnType<Session["planShare"]> {
    return this.#session.planShare(explicitDestination);
  }

  threadLink(): ReturnType<Session["threadLink"]> {
    return this.#session.threadLink();
  }

  checkoutDirectories(): string[] {
    const state = this.#session.state;
    if (state.tag === "unbound") return [];
    return Object.keys(state.tag === "active" ? state.thread.checkouts : state.checkouts);
  }

  dispatch(event: SessionEvent, ctx: ExtensionContext): void {
    if (this.#closed) return;

    const { effects, notices } = this.#session.step(event);
    this.#scheduleSave(ctx);
    this.#updateStatusBar(ctx);

    for (const notice of notices) {
      notifyNotice(notice, ctx);
    }

    this.#runEffects(effects, ctx);
  }

  async close(ctx: ExtensionContext): Promise<void> {
    if (this.#closed) return;

    this.#closed = true;

    for (const cancel of this.#handles.values()) {
      cancel();
    }
    this.#handles.clear();

    this.#statusBar = null;
    ctx.ui.setWidget("delta", undefined);
    await this.#saving;
  }

  #updateStatusBar(ctx: ExtensionContext): void {
    const state = this.#session.state;
    if (state.tag === "unbound") {
      this.#statusBar = null;
      ctx.ui.setWidget("delta", undefined);
      return;
    }

    if (this.#statusBar !== null) {
      this.#statusBar.update(state);
      return;
    }

    let mounted: StatusBarComponent | null = null;
    ctx.ui.setWidget(
      "delta",
      (tui, theme) => {
        mounted = createStatusBarComponent(state, tui, theme);
        return mounted;
      },
      { placement: "aboveEditor" },
    );

    if (mounted !== null) {
      this.#statusBar = mounted;
      return;
    }

    // RPC mode ignores widget factories, so fall back to plain lines.
    ctx.ui.setWidget("delta", renderStatusBar(state, ctx.ui.theme, { showUrl: true }), { placement: "aboveEditor" });
  }

  #scheduleSave(ctx: ExtensionContext): void {
    const state = this.#session.toSavedState();
    if (state === null) return;
    this.#pendingSave = { state, ctx };

    if (this.#saving !== null) return;

    this.#saving = (async () => {
      try {
        while (this.#pendingSave !== null) {
          const next = this.#pendingSave;
          this.#pendingSave = null;

          try {
            await writeSessionState(this.#statePath, next.state);
            this.#lastSaveSucceeded = true;
          } catch (error: unknown) {
            this.#lastSaveSucceeded = false;
            if (!this.#closed) {
              notify(
                `Couldn't save sync state to disk (${errorMessage(error)}). Syncing continues for now, but may not resume automatically after restarting Pi.`,
                "warning",
                next.ctx,
              );
            }
          }
        }
      } finally {
        this.#saving = null;
      }
    })();
  }

  #runEffects(effects: Effect[], ctx: ExtensionContext): void {
    for (const effect of effects) {
      switch (effect.tag) {
        case "create_thread": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => controller.abort());

          void this.#cli.createThread(effect.producerId, effect.publication, controller.signal).then((result) => {
            this.#handles.delete(effect.opId);
            if (this.#closed) return;

            this.dispatch({ tag: "create_thread_result", opId: effect.opId, result }, ctx);
          });
          break;
        }

        case "record_messages": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => controller.abort());

          void this.#recordMessages(effect, ctx, controller.signal).then(({ cursor, result }) => {
            this.#handles.delete(effect.opId);
            this.dispatch({ tag: "record_messages_result", opId: effect.opId, cursor, result }, ctx);
          });
          break;
        }

        case "connect_checkout":
          void this.#connectCheckout(effect, ctx);
          break;

        case "detach_checkout":
          void this.#detachCheckout(effect, ctx);
          break;

        case "watch_thread": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => controller.abort());
          void this.#cli
            .watchThread(effect.threadId, effect.producerId, startCliStream, controller.signal, (update) => {
              this.dispatch({ tag: "thread_watch_update", opId: effect.opId, update }, ctx);
            })
            .catch(processFailure)
            .then((error) => {
              this.#handles.delete(effect.opId);
              this.dispatch({ tag: "thread_watch_ended", opId: effect.opId, error }, ctx);
            });
          break;
        }

        case "deliver_remote_message": {
          const entry = remoteMessageEntry(effect.message);
          const { key } = entry.details;
          if (this.#remoteKeys.has(key)) break;

          // Pi can queue the message until a safe turn boundary. Keep its key
          // in memory now and recover it from the message itself on restart.
          try {
            this.#sendMessage(entry, { triggerTurn: false });
            this.#remoteKeys.add(key);
          } catch (error: unknown) {
            notify(`Couldn't deliver a message from Delta (${errorMessage(error)}).`, "warning", ctx);
          }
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
        const result = await findOrCreateWorktreeRef(this.#cli, effect, ctx, signal).catch(checkoutProcessFailure);
        this.dispatch({ tag: "connect_checkout_result", directory, opId, result }, ctx);
        return;
      }

      // Keep the new reference on disk before a mount can bind the checkout to it.
      await this.#saving;
      if (signal.aborted) return;
      const result = await mountWorktree(this.#cli, effect, reference, ctx, signal).catch(checkoutProcessFailure);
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
      await this.#saving;
      if (signal.aborted) return;
      const result = this.#lastSaveSucceeded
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

  // TODO: Handle Pi /tree branch switches cleanly and record subagent sessions.
  async #recordMessages(
    effect: Extract<Effect, { tag: "record_messages" }>,
    ctx: ExtensionContext,
    signal: AbortSignal,
  ): Promise<Omit<Extract<SessionEvent, { tag: "record_messages_result" }>, "tag" | "opId">> {
    let cursor = effect.cursor;

    try {
      // Unlike the active branch, append order doesn't change when Pi switches branches.
      const entries = ctx.sessionManager.getEntries();
      const { entryId } = cursor;
      const index = entryId === null ? -1 : entries.findLastIndex((entry) => entry.id === entryId);

      if (entryId !== null && index === -1) {
        return {
          cursor,
          result: {
            ok: false,
            error: { code: "history_missing", retryable: false, reason: "saved message is missing from Pi history" },
          },
        };
      }

      const translated = translateEntries(entries, index + 1, ctx.cwd);
      if (translated.length === 0) {
        return { cursor, result: { ok: true, value: undefined } };
      }

      if (!ctx.sessionManager.getSessionFile()) {
        return {
          cursor,
          result: {
            ok: false,
            error: { code: "session_not_saved", retryable: false, reason: "Pi session history is not saved" },
          },
        };
      }

      const records = sequenceEntries(translated, cursor.sequence);
      const outcome = await this.#cli.appendRecords(effect.threadId, effect.producerId, records, signal);
      cursor = advanceCursor(cursor, records, outcome.acknowledged);

      if (outcome.error !== null) {
        return { cursor, result: { ok: false, error: outcome.error } };
      }

      return { cursor, result: { ok: true, value: undefined } };
    } catch (error: unknown) {
      return { cursor, result: { ok: false, error: { code: null, retryable: true, reason: errorMessage(error) } } };
    }
  }
}

function sessionStatePath(sessionId: string): string {
  return join(getAgentDir(), "delta", "sessions", `${encodeURIComponent(sessionId)}.json`);
}

async function restoreSession(
  path: string,
  clock: { now(): number },
  ctx: ExtensionContext,
): Promise<{ session: Session; effects: Effect[] } | null> {
  let raw: string;

  try {
    raw = await readFile(path, "utf8");
  } catch (error: unknown) {
    if (!isEnoent(error)) {
      notify(restoreFailedNotice(errorMessage(error)), "warning", ctx);
    }
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    notify(restoreFailedNotice(errorMessage(error)), "warning", ctx);
    return null;
  }

  const restored = Session.restore(parsed, clock);
  if (!restored.ok) {
    notify(restoreFailedNotice(restored.error), "warning", ctx);
    return null;
  }

  return restored.value;
}

function restoreFailedNotice(detail: string): string {
  return `Couldn't restore this session's previous Delta sync state (${detail}). Your Pi conversation is unaffected; run /delta-share if you want to reconnect it.`;
}

async function writeSessionState(path: string, state: SavedSessionState): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.${randomUUID()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  await rename(tempPath, path);
}

function isEnoent(error: unknown): boolean {
  if (!(error instanceof Error)) return false;

  const record = error as unknown as Record<string, unknown>;
  return record.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function processFailure(error: unknown): CommandError {
  return { code: null, reason: errorMessage(error), retryable: true };
}

function checkoutProcessFailure(error: unknown) {
  return { ok: false as const, error: processFailure(error) };
}
