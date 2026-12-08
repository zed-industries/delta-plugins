import { execFile } from "node:child_process";
import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { producerId } from "../core/ids.ts";
import { DeltaCli } from "../core/runtime/cli.ts";
import type { ProcessOutput, RunProcessOptions } from "../core/runtime/cli.ts";
import { DeltaPiSession } from "./session.ts";
import { choosePublication, repositoryPublication, setupRepository } from "./sharing.ts";
import { notify } from "./ui.ts";

export default function delta(pi: ExtensionAPI): void {
  const cli = new DeltaCli({
    source: "pi",
    producerName: "Pi",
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

    // TODO: Offer one-time /delta-setup on startup when a trusted Git repo has no .delta/settings.json yet.
    pendingAutomaticShare = session;
    void repositoryPublication(ctx.cwd)
      .then((result) => {
        if (pendingAutomaticShare !== session) return;
        pendingAutomaticShare = null;

        if (!result.ok) {
          notify(result.error, "warning", ctx);
          return;
        }

        if (result.value !== null) {
          session.dispatch(
            { tag: "share", producerId: producerId(ctx.sessionManager.getSessionId()), publication: result.value },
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

  // TODO: Wire live turn start/end and abort hooks for streaming status, turn fencing, and _meta.delta live-turn telemetry.
  // TODO: Call delta thread capture start/stop around editing tools (bash/edit/write) once worktree mounts exist, and generate post-turn search summaries.
  // Read saved history; message_end runs before Pi saves the final message.
  const recordSavedMessages = (_event: unknown, ctx: ExtensionContext): void => {
    active?.dispatch({ tag: "check_messages" }, ctx);
  };
  pi.on("message_start", recordSavedMessages);
  pi.on("context", recordSavedMessages);
  pi.on("tool_execution_start", recordSavedMessages);
  pi.on("turn_end", recordSavedMessages);
  pi.on("agent_settled", recordSavedMessages);
  pi.on("session_info_changed", recordSavedMessages);

  // TODO: Add /delta-join, /delta-attach (and directory additions), /delta-unshare, /delta-invite, /delta-org, and /delta-update commands.
  pi.registerCommand("delta-share", {
    description: "Sync this Pi session to Delta",
    handler: async (args, ctx) => {
      pendingAutomaticShare = null;
      const session = active;
      if (session === null) return;

      if (!ctx.sessionManager.getSessionFile()) {
        notify(
          "This session doesn't save history (started with --no-session). Start Pi without --no-session to sync to Delta.",
          "error",
          ctx,
        );
        return;
      }

      const saved = session.state.tag === "unbound" ? null : session.state.publication;
      if (saved !== null && args.trim()) {
        notify("This session's organization and visibility are already set.", "warning", ctx);
        return;
      }

      if (session.isSyncing) {
        notify("This session is already syncing to Delta.", "info", ctx);
        return;
      }

      try {
        const choice = saved === null ? await choosePublication(args, cli, ctx) : { ok: true as const, value: saved };
        if (active !== session) return;
        if (!choice.ok) {
          notify(choice.error, "error", ctx);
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
    description: "Configure automatic Delta syncing for this repo",
    handler: async (_args, ctx) => {
      const session = active;
      try {
        const result = await setupRepository(cli, ctx, () => active === session);
        if (active !== session) return;
        if (!result.ok) {
          notify(result.error, "error", ctx);
        } else if (result.value !== null) {
          notify(result.value, "info", ctx);
        }
      } catch (error: unknown) {
        if (active === session) {
          reportError(ctx, error);
        }
      }
    },
  });

  pi.registerCommand("delta-pause", {
    description: "Pause syncing this Pi session to Delta",
    handler: async (_args, ctx) => {
      pendingAutomaticShare = null;
      const session = active;
      if (session === null) return;

      if (session.state.tag === "unbound") {
        notify("This session isn't syncing to Delta.", "info", ctx);
        return;
      }

      if (session.state.tag === "paused") {
        const message =
          session.state.publication === null
            ? "Syncing is already paused. Run /delta-share to choose a destination."
            : "Syncing is already paused. Run /delta-resume to continue.";
        notify(message, "info", ctx);
        return;
      }

      session.dispatch({ tag: "pause" }, ctx);
      notify("Syncing paused. Run /delta-resume when you want to continue.", "info", ctx);
    },
  });

  pi.registerCommand("delta-resume", {
    description: "Resume syncing this Pi session to Delta",
    handler: async (_args, ctx) => {
      const session = active;
      if (session === null) return;

      if (session.state.tag === "unbound") {
        notify("This session isn't syncing to Delta yet. Run /delta-share to start.", "info", ctx);
        return;
      }

      if (session.isSyncing) {
        notify("This session is already syncing to Delta.", "info", ctx);
        return;
      }

      if (session.state.tag === "paused" && session.state.publication === null) {
        notify("No destination is set for this session. Run /delta-share to choose one.", "error", ctx);
        return;
      }

      session.dispatch({ tag: "resume" }, ctx);
    },
  });

  pi.registerCommand("delta-link", {
    description: "Show and copy the Delta link for this session",
    handler: async (_args, ctx) => {
      const session = active;
      if (session === null) return;

      if (session.state.tag === "unbound") {
        notify("This session isn't syncing to Delta yet. Run /delta-share to start.", "info", ctx);
        return;
      }

      if (session.url === null) {
        const message =
          session.state.tag === "paused" && session.state.publication === null
            ? "No destination is set for this session. Run /delta-share to choose one."
            : "The link isn't ready yet. It will appear once Delta finishes uploading this session.";
        notify(message, "info", ctx);
        return;
      }

      const { url } = session;
      try {
        await copyToClipboard(url);
        notify(`Copied link: ${url}`, "info", ctx);
      } catch {
        notify(url, "info", ctx);
      }
    },
  });
}

function reportError(ctx: ExtensionContext, error: unknown): void {
  notify(error instanceof Error ? error.message : String(error), "error", ctx);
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
