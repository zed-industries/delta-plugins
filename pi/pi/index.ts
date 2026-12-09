import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { copyToClipboard, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { producerId } from "../core/ids.ts";
import { DeltaCli } from "../core/runtime/cli.ts";
import type { ProcessOutput, RunProcessOptions } from "../core/runtime/cli.ts";
import { startCliStream } from "./cli-stream.ts";
import { REMOTE_MESSAGE_TYPE } from "./remote.ts";
import { DeltaPiSession, prepareJoinedResume, sessionStatePath, writeSessionState } from "./session.ts";
import { choosePublication, repositoryPublication, repositoryRoot, setupRepository } from "./sharing.ts";
import { formatFailure, notify, notifyNotice, renderRemoteMessage } from "./ui.ts";

export default function delta(pi: ExtensionAPI): void {
  pi.registerMessageRenderer(REMOTE_MESSAGE_TYPE, renderRemoteMessage);

  const cli = new DeltaCli({
    source: "pi",
    producerName: "Pi",
    runProcess,
    executable: process.env.DELTA_CLI,
  });

  let active: DeltaPiSession | null = null;
  let pendingAutomaticShare: DeltaPiSession | null = null;
  let joining = false;

  pi.on("session_before_switch", async (event, ctx) => {
    if (event.reason === "resume" && event.targetSessionFile !== undefined) {
      await prepareJoinedResume(cli, event.targetSessionFile, ctx);
    }
  });

  pi.on("session_start", async (event, ctx) => {
    pendingAutomaticShare = null;
    await active?.close(ctx);
    const session = await DeltaPiSession.start(cli, pi.sendMessage.bind(pi), ctx);
    active = session;

    const { reason } = event;
    if (reason !== "new" && reason !== "startup") return;
    const plan = session.planShare(false);
    if (!plan.ok || plan.value.tag !== "new") return;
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

  // TODO: Add /delta-unshare, /delta-invite, /delta-org, and /delta-update.
  pi.registerCommand("delta-share", {
    description: "Sync this Pi session and its Git repository to Delta",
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

      const explicitDestination = args.trim().length > 0;
      const plan = session.planShare(explicitDestination);
      if (!plan.ok) {
        notifyNotice(plan.error, ctx);
        return;
      }

      if (plan.value.tag === "resume") {
        session.dispatch({ tag: "resume" }, ctx);
        return;
      }

      try {
        const choice = await choosePublication(args, cli, ctx);
        if (active !== session) return;
        if (!choice.ok) {
          notify(choice.error, "error", ctx);
          return;
        }

        const publication = choice.value;
        if (publication === null) return;

        let directory: string | null = null;
        if (plan.value.tag === "new") {
          try {
            directory = await repositoryRoot(ctx.cwd);
          } catch (error: unknown) {
            if (active !== session) return;
            notify(
              `Couldn't find the Git repository: ${error instanceof Error ? error.message : String(error)}. Chat will still sync.`,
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
            explicitDestination,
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

  pi.registerCommand("delta-join", {
    description: "Join a shared Delta thread in a new Pi session: /delta-join <link-or-thread-id>",
    handler: async (args, ctx) => {
      const target = args.trim();
      if (!target) {
        notify("Usage: /delta-join <link-or-thread-id>", "info", ctx);
        return;
      }

      const session = active;
      if (session === null) return;

      if (!ctx.isIdle()) {
        notify("Wait for the current turn to finish before joining a Delta thread.", "warning", ctx);
        return;
      }

      const currentJoined = session.joinedThread();
      if (currentJoined !== null && (target === currentJoined.threadId || target === currentJoined.url)) {
        session.dispatch({ tag: "resume" }, ctx);
        return;
      }

      if (joining) {
        notify("Already joining a Delta thread.", "info", ctx);
        return;
      }

      pendingAutomaticShare = null;
      joining = true;
      const controller = new AbortController();
      let sessionFile: string | null = null;
      let statePath: string | null = null;
      let switched = false;

      try {
        notify("Joining Delta thread...", "info", ctx);
        const owner = randomUUID();
        const mounted = await cli.mountThread(target, owner, { join: true }, startCliStream, controller.signal);
        if (active !== session) return;

        if (!mounted.ok) {
          notify(`Couldn't join that thread. ${formatFailure(mounted.error, "/delta-join")}`, "error", ctx);
          return;
        }

        const { threadId, directory, worktrees } = mounted.value;
        if (currentJoined !== null && currentJoined.threadId === threadId) {
          session.dispatch({ tag: "resume" }, ctx);
          return;
        }

        const targetCwd = worktrees.length === 1 ? worktrees[0]!.directory : directory;
        const manager = SessionManager.create(targetCwd);
        const newSessionId = manager.getSessionId();
        const path = manager.getSessionFile();
        const header = manager.getHeader();
        if (!path || header === null) {
          notify("Pi couldn't create a session file for the joined thread.", "error", ctx);
          return;
        }

        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(path, `${JSON.stringify(header)}\n`, { flag: "wx", mode: 0o600 });
        sessionFile = path;
        statePath = sessionStatePath(newSessionId);
        await writeSessionState(statePath, {
          tag: "active",
          mode: "joined",
          producerId: producerId(newSessionId),
          threadId,
          url: null,
          cursor: { entryId: null, sequence: 1 },
          owner,
        });

        // Keep this initial mount open while Pi switches; session_start opens its own mount connection before returning.
        const { cancelled } = await ctx.switchSession(sessionFile);
        switched = !cancelled;
      } catch (error: unknown) {
        if (active === session) {
          reportError(ctx, error);
        }
      } finally {
        joining = false;
        controller.abort();
        if (!switched) {
          await Promise.allSettled([
            ...(sessionFile === null ? [] : [unlink(sessionFile)]),
            ...(statePath === null ? [] : [unlink(statePath)]),
          ]);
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
      active?.dispatch({ tag: "pause" }, ctx);
    },
  });

  pi.registerCommand("delta-resume", {
    description: "Resume syncing this Pi session to Delta",
    handler: async (_args, ctx) => {
      active?.dispatch({ tag: "resume" }, ctx);
    },
  });

  pi.registerCommand("delta-attach", {
    description: "Sync another Git repository to the Delta thread: /delta-attach <path>",
    handler: async (args, ctx) => {
      const path = args.trim();
      if (!path) {
        notify("Usage: /delta-attach <path>", "info", ctx);
        return;
      }

      const session = active;
      if (session === null) return;

      try {
        const directory = await repositoryRoot(resolveCheckoutPath(path, ctx.cwd));
        if (active !== session) return;
        if (directory === null) {
          notify("That path isn't in a Git repository.", "warning", ctx);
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

  pi.registerCommand("delta-detach", {
    description: "Remove a repository from the Delta thread without deleting its files: /delta-detach [<name-or-path>]",
    handler: async (args, ctx) => {
      const session = active;
      if (session === null) return;

      if (session.joinedThread() !== null) {
        notifyNotice({ tag: "joined_checkouts_managed" }, ctx);
        return;
      }

      const target = args.trim();
      const directories = session.checkoutDirectories();
      if (!target) {
        notify(
          directories.length ? `Checkouts:\n${directories.join("\n")}` : "This session has no checkouts.",
          "info",
          ctx,
        );
        return;
      }

      let directory: string | undefined;
      if (/[\\/]/.test(target) || [".", "..", "~"].includes(target) || isAbsolute(target)) {
        const path = resolveCheckoutPath(target, ctx.cwd);
        // A deleted checkout can still be detached by its recorded path.
        const canonical = await realpath(path).catch(() => path);
        if (active !== session) return;
        directory = containingCheckout(canonical, directories) ?? containingCheckout(path, directories);
      } else {
        const matches = directories.filter((path) => basename(path) === target);
        if (matches.length > 1) {
          notify(
            `More than one checkout is named ${target}. Use one of these paths:\n${matches.join("\n")}`,
            "warning",
            ctx,
          );
          return;
        }
        directory = matches[0];
      }

      if (directory === undefined) {
        notifyNotice({ tag: "checkout_not_found" }, ctx);
        return;
      }
      session.dispatch({ tag: "detach_checkout", directory }, ctx);
    },
  });

  pi.registerCommand("delta-link", {
    description: "Show and copy the Delta link for this session",
    handler: async (_args, ctx) => {
      const session = active;
      if (session === null) return;

      const link = session.threadLink();
      if (!link.ok) {
        notifyNotice(link.error, ctx);
        return;
      }

      const url = link.value;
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

function resolveCheckoutPath(path: string, cwd: string): string {
  return path === "~" || /^~[\\/]/.test(path) ? resolve(homedir(), path.slice(2)) : resolve(cwd, path);
}

function containingCheckout(path: string, directories: readonly string[]): string | undefined {
  let deepest: string | undefined;
  for (const directory of directories) {
    const inside = relative(directory, path);
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) continue;
    if (deepest === undefined || directory.length > deepest.length) {
      deepest = directory;
    }
  }
  return deepest;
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
