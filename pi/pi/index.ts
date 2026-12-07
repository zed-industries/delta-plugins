import { execFile } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { producerId } from "../core/ids.ts";
import type { OpId } from "../core/ids.ts";
import { createDeltaCli } from "../core/runtime/cli.ts";
import type { ProcessOutput, RunProcessOptions } from "../core/runtime/cli.ts";
import { Session } from "../core/session.ts";
import type { Effect, Notice, SessionEvent, SessionState } from "../core/session.ts";

export default function delta(pi: ExtensionAPI): void {
  const cli = createDeltaCli({
    source: "pi",
    runProcess,
    executable: process.env.DELTA_CLI,
  });

  let session: Session | null = null;
  const handles = new Map<OpId, () => void>();

  const clearHandles = () => {
    for (const cancel of handles.values()) {
      cancel();
    }
    handles.clear();
  };

  const runEffects = (effects: Effect[], current: Session, ctx: ExtensionContext) => {
    for (const effect of effects) {
      switch (effect.tag) {
        case "create_thread": {
          const controller = new AbortController();
          handles.set(effect.opId, () => controller.abort());

          void cli.createThread(effect.producerId, controller.signal).then((result) => {
            handles.delete(effect.opId);
            if (session !== current) return;

            dispatch({ tag: "thread_create_result", opId: effect.opId, result }, ctx);
          });
          break;
        }

        case "schedule_timer": {
          const delayMs = Math.max(0, effect.at - Date.now());
          const timer = setTimeout(() => {
            handles.delete(effect.opId);
            if (session !== current) return;

            dispatch(effect.event, ctx);
          }, delayMs);

          // Avoid keeping Node alive if Pi exits without firing session_shutdown.
          timer.unref();
          handles.set(effect.opId, () => clearTimeout(timer));
          break;
        }

        case "cancel": {
          const cancel = handles.get(effect.opId);
          if (cancel !== undefined) {
            handles.delete(effect.opId);
            cancel();
          }
          break;
        }
      }
    }
  };

  const dispatch = (event: SessionEvent, ctx: ExtensionContext) => {
    if (session === null) return;

    const current = session;
    const { effects, notices } = current.step(event);

    ctx.ui.setStatus("delta", formatStatus(current.state));

    for (const notice of notices) {
      deliverNotice(notice, ctx);
    }

    runEffects(effects, current, ctx);
  };

  pi.on("session_start", (_event, ctx) => {
    clearHandles();
    session = new Session({ now: () => Date.now() });
    ctx.ui.setStatus("delta", formatStatus(session.state));
  });

  pi.on("session_shutdown", (_event, ctx) => {
    clearHandles();
    session = null;
    ctx.ui.setStatus("delta", undefined);
  });

  pi.registerCommand("delta-share", {
    description: "Share this Pi session to a Delta thread",
    handler: async (args, ctx) => {
      const visibility = args.trim() === "private" ? "private" : "org";
      dispatch(
        {
          tag: "share",
          producerId: producerId(ctx.sessionManager.getSessionId()),
          visibility,
        },
        ctx,
      );
    },
  });

  pi.registerCommand("delta-pause", {
    description: "Pause Delta syncing for this Pi session",
    handler: async (_args, ctx) => {
      dispatch({ tag: "pause" }, ctx);
    },
  });

  pi.registerCommand("delta-resume", {
    description: "Resume Delta syncing for this Pi session",
    handler: async (_args, ctx) => {
      dispatch({ tag: "resume" }, ctx);
    },
  });
}

const MAX_BUFFER_BYTES = 1024 * 1024;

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

function deliverNotice(notice: Notice, ctx: ExtensionContext): void {
  const text = formatNotice(notice);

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

function runProcess(argv: string[], options: RunProcessOptions): Promise<ProcessOutput> {
  const [executable, ...args] = argv;
  if (executable === undefined) {
    return Promise.resolve({ tag: "failed", reason: "empty command" });
  }

  return new Promise((resolve) => {
    execFile(
      executable,
      args,
      {
        encoding: "utf8",
        timeout: options.timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        signal: options.signal,
        env: { ...process.env, ...options.env },
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ tag: "exited", exitCode: 0, stdout, stderr });
          return;
        }

        const code = errorCode(error);
        if (code === "ENOENT") {
          resolve({ tag: "not_found" });
          return;
        }

        if (error.name === "AbortError" || code === "ABORT_ERR") {
          resolve({ tag: "aborted" });
          return;
        }

        if (typeof error.code === "number") {
          resolve({ tag: "exited", exitCode: error.code, stdout, stderr });
          return;
        }

        resolve({ tag: "failed", reason: stderr.trim() || error.message });
      },
    );
  });
}

function errorCode(error: Error): string | null {
  const record = error as unknown as Record<string, unknown>;
  return typeof record.code === "string" ? record.code : null;
}
