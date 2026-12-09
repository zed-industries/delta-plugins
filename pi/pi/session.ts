import { randomUUID } from "node:crypto";
import { access, mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OpId, ThreadId, WorktreeRef } from "../core/ids.ts";
import { isNonEmptyString, isRecord } from "../core/json.ts";
import type { DeltaCli } from "../core/runtime/cli.ts";
import { parseSavedSessionState, Session } from "../core/session.ts";
import type { CommandError, Effect, SavedSessionState, SessionEvent } from "../core/session.ts";
import { findOrCreateWorktreeRef, mountWorktree } from "./checkout.ts";
import { startCliStream } from "./cli-stream.ts";
import { remoteMessageEntry, remoteMessageKeys } from "./remote.ts";
import { chooseDestination } from "./sharing.ts";
import { advanceCursor, readTurnEntry, sequenceEntries, translateEntries, TURN_ENTRY } from "./transcript.ts";
import type { TurnEntry } from "./transcript.ts";
import { createStatusBarComponent, notify, notifyNotice, renderStatusBar } from "./ui.ts";
import type { StatusBarComponent } from "./ui.ts";

const INITIAL_MOUNT_WAIT_MS = 2_000;
const RELEASE_REQUEST_MS = 750;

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

  let raw: string;
  try {
    raw = await readFile(sessionStatePath(header.id), "utf8");
  } catch {
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }

  const saved = parseSavedSessionState(parsed);
  if (!saved.ok || saved.value.mode !== "joined" || saved.value.tag !== "active") return;

  const controller = new AbortController();
  const result = await cli
    .mountThread(saved.value.threadId, saved.value.owner, { join: false }, startCliStream, controller.signal)
    .catch(checkoutProcessFailure);
  controller.abort();
  if (!result.ok) {
    notify(`Couldn't restore the joined checkout before resuming (${result.error.reason}).`, "warning", ctx);
  }
}

export class DeltaPiSession {
  #session: Session;
  #cli: DeltaCli;
  #statePath: string;
  #pi: ExtensionAPI;
  #liveTurnId: string | null = null;
  #remoteKeys: Set<string>;
  #handles = new Map<OpId, () => void>();
  #statusBar: StatusBarComponent | null = null;
  #pendingSave: { state: SavedSessionState; ctx: ExtensionContext } | null = null;
  #saving: Promise<void> | null = null;
  #initialMountReady: Promise<void> | null = null;
  #lastSaveSucceeded = true;
  #closed = false;

  private constructor(session: Session, cli: DeltaCli, statePath: string, pi: ExtensionAPI, remoteKeys: Set<string>) {
    this.#session = session;
    this.#cli = cli;
    this.#statePath = statePath;
    this.#pi = pi;
    this.#remoteKeys = remoteKeys;
  }

  static async start(cli: DeltaCli, pi: ExtensionAPI, ctx: ExtensionContext): Promise<DeltaPiSession> {
    // TODO: Acquire an adapter-owned per-session lock so two Pi processes on the same session file can't write to Delta concurrently.
    // TODO: Detect Delta-managed checkouts on startup and offer to continue the session as a subthread.
    const clock = { now: () => Date.now() };
    const statePath = sessionStatePath(ctx.sessionManager.getSessionId());
    const restored = await restoreSession(statePath, clock, ctx);

    const keys = remoteMessageKeys(ctx.sessionManager.getEntries());
    const instance = new DeltaPiSession(restored?.session ?? new Session(clock), cli, statePath, pi, keys);
    instance.#updateStatusBar(ctx);

    if (restored !== null) {
      // The old Pi run cannot finish a turn after this session is reopened.
      const last = ctx.sessionManager.getEntries().findLast((entry) => readTurnEntry(entry) !== null);
      const turn = last === undefined ? null : readTurnEntry(last);
      if (turn?.tag === "start") {
        instance.#writeTurn({ tag: "finish", id: turn.id, aborted: true }, ctx);
      }
      void instance.#runEffects(restored.effects, ctx);
      if (instance.#initialMountReady !== null) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          instance.#initialMountReady,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, INITIAL_MOUNT_WAIT_MS);
            timer.unref();
          }),
        ]);
        clearTimeout(timer);
      }
    }

    return instance;
  }

  startTurn(ctx: ExtensionContext): void {
    if (this.#closed || this.#liveTurnId !== null || this.#session.state.tag !== "active") return;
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
    const id = this.#liveTurnId;
    if (id !== null) {
      this.#liveTurnId = null;
      this.#writeTurn({ tag: "finish", id, aborted }, ctx);
    }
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
    return this.#session.planShare(explicitDestination);
  }

  threadLink(): ReturnType<Session["threadLink"]> {
    return this.#session.threadLink();
  }

  joinedThread(): { threadId: ThreadId; url: string | null } | null {
    const state = this.#session.state;
    if (state.tag === "paused" && state.mode === "joined") {
      return { threadId: state.threadId, url: state.url };
    }
    if (state.tag === "active" && state.thread.tag === "ready" && state.thread.mounts.tag === "thread") {
      return { threadId: state.thread.threadId, url: state.thread.url };
    }
    return null;
  }

  checkoutDirectories(): string[] {
    const current = this.#session.state;
    const state = current.tag === "choosing_destination" ? current.previous : current;
    if (state.tag === "unbound") return [];
    if (state.tag === "paused") return state.mode === "shared" ? Object.keys(state.checkouts) : [];
    if (state.thread.tag === "ready") {
      return state.thread.mounts.tag === "checkouts" ? Object.keys(state.thread.mounts.checkouts) : [];
    }
    return Object.keys(state.thread.checkouts);
  }

  checkoutDirectory(reference: WorktreeRef): string | null {
    const state = this.#session.state;
    if (this.#closed || state.tag !== "active" || state.thread.tag !== "ready") return null;

    const { mounts, watch } = state.thread;
    if (watch.tag === "live" && watch.worktrees !== null && !watch.worktrees.includes(reference)) return null;

    const directories =
      mounts.tag === "checkouts"
        ? Object.entries(mounts.checkouts).flatMap(([directory, checkout]) =>
            checkout.tag === "mounted" && checkout.reference === reference ? [directory] : [],
          )
        : mounts.state.tag === "mounted"
          ? mounts.state.worktrees.flatMap((checkout) => (checkout.reference === reference ? [checkout.directory] : []))
          : [];
    return directories.length === 1 ? directories[0]! : null;
  }

  dispatch(event: SessionEvent, ctx: ExtensionContext): void {
    if (this.#closed) return;

    const { effects, notices } = this.#session.step(event);
    this.#scheduleSave(ctx);
    this.#updateStatusBar(ctx);

    for (const notice of notices) {
      notifyNotice(notice, ctx);
    }

    void this.#runEffects(effects, ctx);
  }

  async close(ctx: ExtensionContext): Promise<void> {
    if (this.#closed) return;

    this.#closed = true;

    try {
      await this.#runEffects(this.#session.step({ tag: "close" }).effects, ctx);
    } finally {
      for (const cancel of this.#handles.values()) {
        cancel();
      }
      this.#handles.clear();

      this.#statusBar = null;
      ctx.ui.setWidget("delta", undefined);
      await this.#saving;
    }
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

  #runEffects(effects: Effect[], ctx: ExtensionContext): Promise<void> | undefined {
    let release: Promise<void> | undefined;
    for (const effect of effects) {
      switch (effect.tag) {
        case "choose_destination": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => controller.abort());
          void chooseDestination(effect, this.#cli, ctx, controller.signal)
            .catch((error: unknown) => ({ ok: false as const, error: errorMessage(error) }))
            .then((result) => {
              this.#handles.delete(effect.opId);
              this.dispatch({ tag: "choose_destination_result", opId: effect.opId, result }, ctx);
            });
          break;
        }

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
            if (!result.ok && !this.#closed && this.#session.state.tag === "paused") {
              notify(`Delta may still show Pi running: ${result.error.reason}`, "warning", ctx);
            }
          });
          break;
        }

        case "abort_turn":
          if (this.#liveTurnId === effect.id && !ctx.signal?.aborted) {
            ctx.abort();
            notify("Turn was stopped by another collaborator", "info", ctx);
          }
          break;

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
          const { message } = effect;
          const context =
            message.tag === "comment" && message.chain !== null && message.chain !== message.id
              ? { branch: ctx.sessionManager.getBranch(), idle: ctx.isIdle() }
              : undefined;
          const entry = remoteMessageEntry(message, context);
          const { key } = entry.details;
          if (this.#remoteKeys.has(key)) break;

          // Pi can queue the message until a safe turn boundary. Keep its key
          // in memory now and recover it from the message itself on restart.
          try {
            this.#pi.sendMessage(entry, { triggerTurn: false });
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
    return release;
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

  // TODO: Handle Pi /tree branch switches cleanly and record subagent sessions.
  async #recordMessages(
    effect: Extract<Effect, { tag: "record_messages" | "finish_recorded_turn" }>,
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
          needsAnotherPass: false,
          result: {
            ok: false,
            error: { code: "history_missing", retryable: false, reason: "saved message is missing from Pi history" },
          },
        };
      }

      let end = entries.length;
      if (effect.tag === "finish_recorded_turn") {
        // Include only entries saved before pause, never later local prompts.
        const finish = entries.findIndex((entry, i) => {
          if (i <= index) return false;
          const turn = readTurnEntry(entry);
          return turn?.tag === "finish" && turn.id === cursor.turn?.id;
        });
        if (finish < 0) return { cursor, needsAnotherPass: false, result: { ok: true, value: undefined } };
        end = finish + 1;
      }
      const translated = translateEntries(entries.slice(0, end), index + 1, ctx.cwd);
      if (translated.length === 0) {
        return { cursor, needsAnotherPass: false, result: { ok: true, value: undefined } };
      }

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
        await this.#saving;
        if (!this.#lastSaveSucceeded) {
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
      if (index < 0) {
        try {
          await access(sessionFile);
        } catch {
          return { cursor, needsAnotherPass: false, result: { ok: true, value: undefined } };
        }
      }
      if (signal.aborted) return { cursor, needsAnotherPass: false, result: { ok: true, value: undefined } };

      const { records, claim, needsAnotherPass } = sequenceEntries(
        translated,
        cursor,
        effect.tag === "record_messages" ? this.#liveTurnId : null,
      );
      if (claim !== undefined) return { cursor: claim, needsAnotherPass, result: { ok: true, value: undefined } };
      const outcome = await this.#cli.appendRecords(effect.threadId, effect.producerId, records, signal);
      cursor = advanceCursor(cursor, records, outcome.acknowledged);

      if (outcome.error !== null) {
        return {
          cursor,
          needsAnotherPass: false,
          fencedTurns: outcome.fencedTurns,
          result: { ok: false, error: outcome.error },
        };
      }

      return { cursor, needsAnotherPass, fencedTurns: outcome.fencedTurns, result: { ok: true, value: undefined } };
    } catch (error: unknown) {
      return {
        cursor,
        needsAnotherPass: false,
        result: { ok: false, error: { code: null, retryable: true, reason: errorMessage(error) } },
      };
    }
  }
}

export function sessionStatePath(sessionId: string): string {
  return join(getAgentDir(), "delta", "sessions", `${encodeURIComponent(sessionId)}.json`);
}

async function readSessionHeader(path: string): Promise<{ id: string; cwd: string } | null> {
  let handle;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(16 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const firstLine = buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0];
    if (!firstLine) return null;

    const header: unknown = JSON.parse(firstLine);
    if (isRecord(header) && header.type === "session" && isNonEmptyString(header.id) && isNonEmptyString(header.cwd)) {
      return { id: header.id, cwd: header.cwd };
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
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

export async function writeSessionState(path: string, state: SavedSessionState): Promise<void> {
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
