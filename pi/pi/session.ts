import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OpId } from "../core/ids.ts";
import type { DeltaCli } from "../core/runtime/cli.ts";
import { Session } from "../core/session.ts";
import type { Effect, Notice, SessionEvent, SessionState } from "../core/session.ts";

export class DeltaPiSession {
  #session: Session;
  #cli: DeltaCli;
  #statePath: string;
  #handles = new Map<OpId, () => void>();
  #pendingSave: { json: string | null; ctx: ExtensionContext } | null = null;
  #saving: Promise<void> | null = null;
  #closed = false;

  private constructor(session: Session, cli: DeltaCli, statePath: string) {
    this.#session = session;
    this.#cli = cli;
    this.#statePath = statePath;
  }

  static async start(cli: DeltaCli, ctx: ExtensionContext): Promise<DeltaPiSession> {
    const clock = { now: () => Date.now() };
    const statePath = sessionStatePath(ctx.sessionManager.getSessionId());
    const restored = await restoreSession(statePath, clock, ctx);

    const instance = new DeltaPiSession(restored?.session ?? new Session(clock), cli, statePath);
    ctx.ui.setStatus("delta", formatStatus(instance.#session.state));

    if (restored !== null) {
      instance.#runEffects(restored.effects, ctx);
    }

    return instance;
  }

  dispatch(event: SessionEvent, ctx: ExtensionContext): void {
    if (this.#closed) return;

    const { effects, notices } = this.#session.step(event);

    this.#scheduleSave(ctx);
    ctx.ui.setStatus("delta", formatStatus(this.#session.state));

    for (const notice of notices) {
      notifyError(formatNotice(notice), ctx);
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

    ctx.ui.setStatus("delta", undefined);
    await this.#saving;
  }

  #scheduleSave(ctx: ExtensionContext): void {
    const state = this.#session.state;
    const json = state.tag === "unbound" ? null : `${JSON.stringify(state)}\n`;
    this.#pendingSave = { json, ctx };
    if (this.#saving !== null) return;

    this.#saving = (async () => {
      while (this.#pendingSave !== null) {
        const next = this.#pendingSave;
        this.#pendingSave = null;

        try {
          await writeSessionState(this.#statePath, next.json);
        } catch (error: unknown) {
          if (!this.#closed) {
            notifyError(`Delta: could not save session state (${errorMessage(error)})`, next.ctx);
          }
        }
      }
    })().finally(() => {
      this.#saving = null;
    });
  }

  #runEffects(effects: Effect[], ctx: ExtensionContext): void {
    for (const effect of effects) {
      switch (effect.tag) {
        case "create_thread": {
          const controller = new AbortController();
          this.#handles.set(effect.opId, () => controller.abort());

          void this.#cli.createThread(effect.producerId, controller.signal).then((result) => {
            this.#handles.delete(effect.opId);
            if (this.#closed) return;

            this.dispatch({ tag: "thread_create_result", opId: effect.opId, result }, ctx);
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
}

function formatStatus(state: Readonly<SessionState>): string | undefined {
  switch (state.tag) {
    case "unbound":
      return undefined;

    case "paused":
      return "Delta: paused";

    case "active": {
      switch (state.thread.tag) {
        case "creating":
          return "Delta: connecting...";

        case "create_backoff":
          return "Delta: reconnecting...";

        case "ready":
          return state.visibility === "org" ? "Delta: org" : "Delta: private";
      }
    }
  }
}

function notifyError(text: string, ctx: ExtensionContext): void {
  if (ctx.hasUI) {
    ctx.ui.notify(text, "error");
  } else {
    process.stderr.write(`${text}\n`);
  }
}

function formatNotice(notice: Notice): string {
  switch (notice.tag) {
    case "thread_create_failed":
      return `Delta: could not create thread (${notice.reason})`;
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
      notifyError(`Delta: could not read saved session state (${errorMessage(error)})`, ctx);
    }
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    notifyError(`Delta: saved session state is corrupted (${errorMessage(error)})`, ctx);
    return null;
  }

  const restored = Session.restore(parsed, clock);
  if (!restored.ok) {
    notifyError(`Delta: saved session state is invalid (${restored.error}); starting unbound`, ctx);
    return null;
  }

  return restored.value;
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
