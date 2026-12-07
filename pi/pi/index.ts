import { execFile } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { producerId } from "../core/ids.ts";
import { createDeltaCli } from "../core/runtime/cli.ts";
import type { ProcessOutput, RunProcessOptions } from "../core/runtime/cli.ts";
import { DeltaPiSession, notifyError } from "./session.ts";
import { choosePublication, repositoryPublication, setupRepository } from "./sharing.ts";

export default function delta(pi: ExtensionAPI): void {
  const cli = createDeltaCli({
    source: "pi",
    runProcess,
    executable: process.env.DELTA_CLI,
  });

  let active: DeltaPiSession | null = null;
  let pendingAutomaticShare: DeltaPiSession | null = null;

  pi.on("session_start", async (event, ctx) => {
    pendingAutomaticShare = null;
    await active?.close(ctx);
    const session = await DeltaPiSession.start(cli, ctx);
    active = session;

    const { reason } = event;
    if (reason !== "new" && reason !== "startup") return;
    if (session.state.tag !== "unbound") return;
    if (!ctx.sessionManager.getSessionFile() || !ctx.isProjectTrusted()) return;

    if (reason === "startup") {
      const hasMessages = ctx.sessionManager.getEntries().some((entry) => entry.type === "message");
      if (hasMessages) return;
    }

    pendingAutomaticShare = session;
    void repositoryPublication(ctx.cwd)
      .then((publication) => {
        if (pendingAutomaticShare !== session) return;
        pendingAutomaticShare = null;
        if (publication !== null) {
          session.dispatch(
            { tag: "share", producerId: producerId(ctx.sessionManager.getSessionId()), publication },
            ctx,
          );
        }
      })
      .catch((error: unknown) => {
        if (pendingAutomaticShare !== session) return;
        pendingAutomaticShare = null;
        reportError(ctx, error);
      });
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    pendingAutomaticShare = null;
    await active?.close(ctx);
    active = null;
  });

  // Read saved history; message_end runs before Pi saves the final message.
  const recordSavedMessages = (_event: unknown, ctx: ExtensionContext): void => {
    active?.dispatch({ tag: "check_messages" }, ctx);
  };
  pi.on("message_start", recordSavedMessages);
  pi.on("context", recordSavedMessages);
  pi.on("tool_execution_start", recordSavedMessages);
  pi.on("turn_end", recordSavedMessages);
  pi.on("agent_settled", recordSavedMessages);

  pi.registerCommand("delta-share", {
    description: "Share this Pi session to a Delta thread",
    handler: async (args, ctx) => {
      pendingAutomaticShare = null;
      const session = active;
      if (session === null) return;

      if (!ctx.sessionManager.getSessionFile()) {
        notifyError("Delta: this session doesn't save history. Start Pi without --no-session to share it.", ctx);
        return;
      }

      const saved = session.state.tag === "unbound" ? null : session.state.publication;
      if (saved !== null && args.trim()) {
        notifyError("Delta: this session's organization and visibility are already set.", ctx);
        return;
      }

      try {
        const choice = saved === null ? await choosePublication(args, cli, ctx) : { ok: true as const, value: saved };
        if (active !== session) return;
        if (!choice.ok) {
          notifyError(`Delta: ${choice.error}`, ctx);
          return;
        }

        const publication = choice.value;
        if (publication === null) return;
        session.dispatch({ tag: "share", producerId: producerId(ctx.sessionManager.getSessionId()), publication }, ctx);
      } catch (error: unknown) {
        if (active === session) {
          reportError(ctx, error);
        }
      }
    },
  });

  pi.registerCommand("delta-setup", {
    description: "Choose how new Pi sessions in this repository publish to Delta",
    handler: async (_args, ctx) => {
      const session = active;
      try {
        const result = await setupRepository(cli, ctx, () => active === session);
        if (active !== session) return;
        if (!result.ok) {
          notifyError(`Delta: ${result.error}`, ctx);
        } else if (result.value !== null) {
          ctx.ui.notify(`Delta: ${result.value}`, "info");
        }
      } catch (error: unknown) {
        if (active === session) {
          reportError(ctx, error);
        }
      }
    },
  });

  pi.registerCommand("delta-pause", {
    description: "Pause Delta syncing for this Pi session",
    handler: async (_args, ctx) => {
      pendingAutomaticShare = null;
      active?.dispatch({ tag: "pause" }, ctx);
    },
  });

  pi.registerCommand("delta-resume", {
    description: "Resume Delta syncing for this Pi session",
    handler: async (_args, ctx) => {
      if (active?.state.tag === "paused" && active.state.publication === null) {
        notifyError("Delta: run /delta-share to choose where this session should publish", ctx);
        return;
      }
      active?.dispatch({ tag: "resume" }, ctx);
    },
  });
}

function reportError(ctx: ExtensionContext, error: unknown): void {
  notifyError(`Delta: ${error instanceof Error ? error.message : String(error)}`, ctx);
}

const MAX_BUFFER_BYTES = 1024 * 1024;

function runProcess(argv: string[], options: RunProcessOptions): Promise<ProcessOutput> {
  const [executable, ...args] = argv;
  if (executable === undefined) {
    return Promise.resolve({ tag: "failed", reason: "empty command" });
  }

  return new Promise((resolve) => {
    const child = execFile(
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
    if (child.stdin !== null) {
      // A cancelled or early-exiting CLI can close the pipe before the write finishes.
      child.stdin.on("error", () => {}); // Use execFile's exit result and any CLI error envelope.
      child.stdin.end(options.stdin);
    }
  });
}

function errorCode(error: Error): string | null {
  const record = error as unknown as Record<string, unknown>;
  return typeof record.code === "string" ? record.code : null;
}
