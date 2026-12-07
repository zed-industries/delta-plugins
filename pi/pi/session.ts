import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OpId } from "../core/ids.ts";
import type { DeltaCli } from "../core/runtime/cli.ts";
import { Session } from "../core/session.ts";
import type { Effect, SessionEvent, SessionState } from "../core/session.ts";
import { createStatusBarComponent, formatNotice, notify, renderStatusBar } from "./ui.ts";
import type { RetryCommand, StatusBarComponent } from "./ui.ts";

// TODO: Persist a ledger of remote item IDs and project collaborator messages and comments into Pi's transcript and model context.
export class DeltaPiSession {
  #session: Session;
  #cli: DeltaCli;
  #statePath: string;
  #handles = new Map<OpId, () => void>();
  #statusBar: StatusBarComponent | null = null;
  #pendingSave: { json: string | null; ctx: ExtensionContext } | null = null;
  #saving: Promise<void> | null = null;
  #closed = false;

  private constructor(session: Session, cli: DeltaCli, statePath: string) {
    this.#session = session;
    this.#cli = cli;
    this.#statePath = statePath;
  }

  static async start(cli: DeltaCli, ctx: ExtensionContext): Promise<DeltaPiSession> {
    // TODO: Acquire an adapter-owned per-session lock so two Pi processes on the same session file can't write to Delta concurrently.
    // TODO: Detect Delta-managed checkouts on startup and offer to continue the session as a subthread.
    const clock = { now: () => Date.now() };
    const statePath = sessionStatePath(ctx.sessionManager.getSessionId());
    const restored = await restoreSession(statePath, clock, ctx);

    const instance = new DeltaPiSession(restored?.session ?? new Session(clock), cli, statePath);
    instance.#updateStatusBar(ctx);

    if (restored !== null) {
      instance.#runEffects(restored.effects, ctx);
    }

    return instance;
  }

  get state(): Readonly<SessionState> {
    return this.#session.state;
  }

  get isSyncing(): boolean {
    return this.#session.isSyncing;
  }

  get url(): string | null {
    return this.#session.url;
  }

  dispatch(event: SessionEvent, ctx: ExtensionContext): void {
    if (this.#closed) return;

    const { effects, notices } = this.#session.step(event);

    this.#scheduleSave(ctx);
    this.#updateStatusBar(ctx);

    const retry: RetryCommand =
      this.#session.state.tag === "paused" && this.#session.state.publication === null
        ? "/delta-share"
        : "/delta-resume";
    for (const notice of notices) {
      const level = notice.tag === "thread_url_ready" ? "info" : "error";
      notify(formatNotice(notice, retry), level, ctx);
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
    const state = this.#session.state;
    const json = state.tag === "unbound" ? null : `${JSON.stringify(state)}\n`;
    this.#pendingSave = { json, ctx };

    if (this.#saving !== null) return;

    this.#saving = (async () => {
      try {
        while (this.#pendingSave !== null) {
          const next = this.#pendingSave;
          this.#pendingSave = null;

          try {
            await writeSessionState(this.#statePath, next.json);
          } catch (error: unknown) {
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

          void this.#cli
            .createThread(effect.producerId, effect.publication, {
              signal: controller.signal,
              checkAudience: effect.binding.tag === "pending",
            })
            .then((result) => {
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

        case "fetch_thread_url": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => controller.abort());

          void this.#cli.getThreadUrl(effect.threadId, effect.producerId, controller.signal).then((result) => {
            this.#handles.delete(effect.opId);
            if (this.#closed) return;

            this.dispatch({ tag: "fetch_thread_url_result", opId: effect.opId, result }, ctx);
          });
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

  // TODO: Translate tool calls, tool results, thinking blocks, images/attachments, and compaction entries instead of only user/assistant text.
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

      for (let i = index + 1; i < entries.length; i++) {
        signal.throwIfAborted();

        const entry = entries[i]!;
        if (entry.type !== "message") continue;

        const { role } = entry.message;
        if (role !== "user" && role !== "assistant") continue;

        const { content } = entry.message;
        const text =
          typeof content === "string"
            ? content
            : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

        if (text.length === 0) continue;

        if (!ctx.sessionManager.getSessionFile()) {
          return {
            cursor,
            result: {
              ok: false,
              error: { code: "session_not_saved", retryable: false, reason: "Pi session history is not saved" },
            },
          };
        }

        const result = await this.#cli.appendMessage(
          effect.threadId,
          effect.producerId,
          cursor.sequence,
          { id: entry.id, role, text },
          signal,
        );

        if (!result.ok) return { cursor, result };

        cursor = { entryId: entry.id, sequence: cursor.sequence + 1 };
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

async function writeSessionState(path: string, json: string | null): Promise<void> {
  if (json === null) {
    try {
      await unlink(path);
    } catch (error: unknown) {
      if (!isEnoent(error)) throw error;
    }
    return;
  }

  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.${randomUUID()}.tmp`;
  await writeFile(tempPath, json, { mode: 0o600 });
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
