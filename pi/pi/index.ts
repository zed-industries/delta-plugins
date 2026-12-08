import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { producerId } from "../core/ids.ts";
import { DeltaCli } from "../core/runtime/cli.ts";
import type { ProcessOutput, RunProcessOptions } from "../core/runtime/cli.ts";
import { DeltaPiSession } from "./session.ts";
import { choosePublication, repositoryPublication, repositoryRoot, setupRepository } from "./sharing.ts";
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
            {
              tag: "share",
              producerId: producerId(ctx.sessionManager.getSessionId()),
              publication: result.value.publication,
              checkoutDirectories: [result.value.directory],
            },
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

  // TODO: Add /delta-join, /delta-unshare, /delta-invite, /delta-org, and /delta-update.
  pi.registerCommand("delta-share", {
    description: "Sync this Pi session and its Git checkout to Delta",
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

        let directory: string | null = null;
        if (session.state.tag === "unbound") {
          try {
            directory = await repositoryRoot(ctx.cwd);
          } catch (error: unknown) {
            if (active !== session) return;
            notify(
              `Couldn't find the Git checkout: ${error instanceof Error ? error.message : String(error)}. Chat will still sync.`,
              "warning",
              ctx,
            );
          }
        }
        if (active !== session) return;

        session.dispatch(
          {
            tag: "share",
            producerId: producerId(ctx.sessionManager.getSessionId()),
            publication,
            checkoutDirectories: directory === null ? [] : [directory],
          },
          ctx,
        );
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

  pi.registerCommand("delta-attach", {
    description: "Sync another Git checkout to the Delta thread: /delta-attach <path>",
    handler: async (args, ctx) => {
      const path = args.trim();
      if (!path) {
        notify("Usage: /delta-attach <path>", "info", ctx);
        return;
      }

      const session = active;
      if (session === null) return;

      const { state } = session;
      if (state.tag === "unbound") {
        notify("Run /delta-share before attaching this checkout.", "info", ctx);
        return;
      }
      if (state.tag === "paused") {
        notify("Resume Delta syncing before attaching this checkout.", "info", ctx);
        return;
      }
      if (state.thread.tag !== "ready") {
        notify("Wait for Delta to connect before attaching this checkout.", "info", ctx);
        return;
      }

      try {
        const directory = await repositoryRoot(
          path === "~" || /^~[\\/]/.test(path) ? resolve(homedir(), path.slice(2)) : resolve(ctx.cwd, path),
        );
        if (active !== session) return;
        if (directory === null) {
          notify("That path isn't in a Git checkout.", "warning", ctx);
          return;
        }

        const current = session.state;
        if (current.tag !== "active" || current.thread.tag !== "ready") return;
        const checkout = current.checkouts[directory];
        if (checkout?.tag === "mounted" || checkout?.tag === "opening") {
          notify(
            checkout.tag === "mounted"
              ? "This checkout is already syncing to Delta."
              : "Delta is already connecting this checkout.",
            "info",
            ctx,
          );
          return;
        }
        session.dispatch({ tag: "attach_checkout", directory }, ctx);
      } catch (error: unknown) {
        if (active === session) {
          reportError(ctx, error);
        }
      }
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
