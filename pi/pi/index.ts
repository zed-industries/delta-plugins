import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { producerId } from "../../core/ids.ts";
import { DeltaCli } from "../../core/runtime/cli.ts";
import type { MountedThread, ProcessOutput, RunProcessOptions } from "../../core/runtime/cli.ts";
import { CliSetup } from "../../core/runtime/setup.ts";
import { importChildMessages } from "./children.ts";
import { startCliStream } from "./cli-stream.ts";
import { REMOTE_MESSAGE_TYPE } from "./remote.ts";
import { DeltaPiSession } from "./session.ts";
import { sessionStatePath, writeSessionState } from "./session-state.ts";
import { parseShareArgs, repositoryPublication, repositoryRoot, setupRepository } from "./sharing.ts";
import { prepareJoinedResume, releaseJoinedCheckouts } from "./thread.ts";
import type { DeltaPiThread } from "./thread.ts";
import { copyThreadLink, formatFailure, notify, notifyNotice, renderRemoteMessage, showSetupProgress } from "./ui.ts";

export default function delta(pi: ExtensionAPI): void {
  const setup = new CliSetup(runProcess, "pi", process.platform === "win32", process.env.DELTA_CLI);
  const cli = new DeltaCli({
    source: "pi",
    producerName: "Pi",
    runProcess,
    resolveExecutable: () => setup.resolve(),
  });

  // The launcher records. A resumed child only reads Delta into its own context.
  if (process.env.PI_SUBAGENT_CHILD === "1") {
    pi.on("session_start", (_event, ctx) => importChildMessages(cli, pi, ctx));
    return;
  }

  let session: DeltaPiSession | null = null;
  const currentThread = () => session?.current ?? null;
  let pendingAutomaticShare: DeltaPiThread | null = null;
  let joining = false;
  let preparing: AbortController | null = null;

  async function prepare(ctx: ExtensionContext): Promise<boolean> {
    if (!ctx.hasUI) return true;
    return runSetup(ctx, (ui, signal) => setup.prepare(ui, signal));
  }

  async function runSetup(ctx: ExtensionContext, action: CliSetup["prepare"]): Promise<boolean> {
    if (preparing) {
      notify("Delta setup is already in progress. Run /delta-pause to stop waiting.", "info", ctx);
      return false;
    }
    const thread = currentThread();
    const controller = new AbortController();
    preparing = controller;
    const { signal } = controller;
    let visible = false;
    const clear = () => {
      if (visible) {
        showSetupProgress(ctx, null);
        visible = false;
      }
    };
    signal.addEventListener("abort", clear, { once: true });
    try {
      const result = await action(
        {
          ask: async (question, action) => (await ctx.ui.select(question, [action, "Not now"], { signal })) === action,
          progress: (message, detail) => {
            if (signal.aborted) return;
            visible = message !== null;
            showSetupProgress(ctx, message, detail);
          },
          open: async (url) => {
            const command =
              process.platform === "win32"
                ? ["rundll32.exe", "url.dll,FileProtocolHandler"]
                : [process.platform === "darwin" ? "/usr/bin/open" : "xdg-open"];
            const output = await runProcess([...command, url], { signal, timeoutMs: 10_000 });
            return output.tag === "exited" && output.exitCode === 0;
          },
          sleep: (ms, signal) => sleep(ms, undefined, { signal }),
        },
        signal,
      );
      if (signal.aborted || currentThread() !== thread) return false;
      if (!result.ok) {
        notify(result.error, "error", ctx);
        return false;
      }
      return result.value;
    } catch (error: unknown) {
      if (!signal.aborted && currentThread() === thread) {
        reportError(ctx, error);
      }
      return false;
    } finally {
      clear();
      if (preparing === controller) {
        preparing = null;
      }
    }
  }

  function cancelSetup() {
    preparing?.abort();
    preparing = null;
  }

  pi.registerMessageRenderer(REMOTE_MESSAGE_TYPE, (message, options, theme) =>
    renderRemoteMessage(message, options, theme, (reference) => currentThread()?.checkoutDirectory(reference) ?? null),
  );

  pi.on("session_before_switch", async (event, ctx) => {
    if (event.reason === "resume" && event.targetSessionFile !== undefined) {
      await prepareJoinedResume(cli, event.targetSessionFile, ctx);
    }
  });

  pi.on("session_start", async (event, ctx) => {
    cancelSetup();
    pendingAutomaticShare = null;
    await session?.close(ctx);
    session = null;
    const forked = event.reason === "fork" || (event.reason === "startup" && process.argv.includes("--fork"));
    session = await DeltaPiSession.start(cli, pi, ctx, forked);
    const thread = currentThread();

    const { reason } = event;
    if (thread === null || forked || (reason !== "new" && reason !== "startup")) return;
    const plan = thread.planShare(false);
    if (!plan.ok || plan.value.tag !== "new") return;
    if (!ctx.sessionManager.getSessionFile() || !ctx.isProjectTrusted()) return;

    if (reason === "startup") {
      const hasMessages = ctx.sessionManager.getEntries().some((entry) => entry.type === "message");
      if (hasMessages) return;
    }

    // TODO: Offer one-time /delta-setup on startup when a trusted Git repo has no .delta/settings.json yet.
    pendingAutomaticShare = thread;
    void repositoryPublication(ctx.cwd)
      .then((result) => {
        if (pendingAutomaticShare !== thread) return;
        pendingAutomaticShare = null;

        if (!result.ok) {
          notify(result.error, "warning", ctx);
          return;
        }

        if (result.value !== null) {
          thread.dispatch(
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
        if (pendingAutomaticShare !== thread) return;
        pendingAutomaticShare = null;
        reportError(ctx, error);
      });
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    cancelSetup();
    pendingAutomaticShare = null;
    await session?.close(ctx);
    session = null;
  });

  // TODO: Include _meta.delta live-turn telemetry and generate post-turn search summaries.
  // Read saved history; message_end runs before Pi saves the final message.
  const recordSavedMessages = (_event: unknown, ctx: ExtensionContext) => session?.checkMessages(ctx);
  pi.on("message_start", recordSavedMessages);
  pi.on("context", recordSavedMessages);
  pi.on("tool_execution_start", (event, ctx) => {
    recordSavedMessages(event, ctx);
    if (event.parentToolCallId === undefined) {
      session?.startEditCapture(event.toolCallId, event.toolName);
    }
    if (event.toolName === "subagent" || event.toolName === "subagent_resume") {
      session?.startChild(event.toolCallId, ctx);
    }
  });
  pi.on("tool_execution_update", (event, ctx) => {
    if (event.toolName === "subagent") {
      session?.observeChild(event.toolCallId, event.partialResult, false, ctx);
    }
  });
  pi.on("tool_execution_end", (event, ctx) => {
    session?.stopEditCapture(event.toolCallId);
    if (event.toolName === "subagent" || event.toolName === "subagent_resume") {
      session?.observeChild(event.toolCallId, event.result, true, ctx);
    }
  });
  pi.on("turn_end", recordSavedMessages);
  pi.on("agent_start", (_event, ctx) => session?.startTurn(ctx));
  pi.on("agent_settled", (event, ctx) => session?.finishTurn(event.aborted, ctx));
  pi.on("session_tree", (event, ctx) => session?.select(ctx, event.oldLeafId));
  pi.on("session_info_changed", recordSavedMessages);

  // TODO: Add /delta-unshare, /delta-invite, /delta-org, and /delta-update.
  pi.registerCommand("delta-share", {
    description: "Sync this Pi session and its Git repository to Delta",
    handler: (args, ctx) => {
      pendingAutomaticShare = null;
      const thread = currentThread();
      if (thread === null) return Promise.resolve();

      if (!ctx.sessionManager.getSessionFile()) {
        notify(
          "This session doesn't save history (started with --no-session). Start Pi without --no-session to sync to Delta.",
          "error",
          ctx,
        );
        return Promise.resolve();
      }

      const share = () =>
        thread.dispatch(
          { tag: "choose_destination", producerId: producerId(ctx.sessionManager.getSessionId()), args },
          ctx,
        );
      const plan = thread.planShare(!!args.trim());
      if (!plan.ok || !parseShareArgs(args).ok) {
        share();
        return Promise.resolve();
      }
      // Sign-in can outlive a turn. Keep the prompt and /delta-pause available.
      void prepare(ctx)
        .then((ready) => {
          if (ready && currentThread() === thread) {
            share();
          }
        })
        .catch((error: unknown) => reportError(ctx, error));
      return Promise.resolve();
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

      const thread = currentThread();
      if (thread === null) return;

      if (!ctx.isIdle()) {
        notify("Wait for the current turn to finish before joining a Delta thread.", "warning", ctx);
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
      let unusedMount: MountedThread | null = null;
      let switched = false;

      try {
        if (!(await prepare(ctx))) return;
        const currentJoined = thread.joinedThread();
        if (currentJoined !== null && (target === currentJoined.threadId || target === currentJoined.url)) {
          thread.dispatch({ tag: "resume" }, ctx);
          return;
        }
        notify("Joining Delta thread...", "info", ctx);
        const owner = randomUUID();
        const mounted = await cli.mountThread(target, owner, { join: true }, startCliStream, controller.signal);
        if (mounted.ok) {
          unusedMount = mounted.value;
        }
        if (currentThread() !== thread) return;

        if (!mounted.ok) {
          notify(`Couldn't join that thread. ${formatFailure(mounted.error, "/delta-join")}`, "error", ctx);
          return;
        }

        const { threadId, directory, worktrees } = mounted.value;
        if (currentJoined !== null && currentJoined.threadId === threadId) {
          thread.dispatch({ tag: "resume" }, ctx);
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

        const root = producerId(newSessionId);
        statePath = sessionStatePath(root);
        await writeSessionState(root, {
          external: null,
          forks: {},
          root: {
            tag: "active",
            mode: "joined",
            producerId: root,
            threadId,
            url: null,
            cursor: { entryId: null, sequence: 1 },
            owner,
          },
        });
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(path, `${JSON.stringify(header)}\n`, { flag: "wx", mode: 0o600 });
        sessionFile = path;

        // Keep this initial mount open while Pi switches; session_start opens its own mount connection before returning.
        const { cancelled } = await ctx.switchSession(sessionFile);
        switched = !cancelled;
      } catch (error: unknown) {
        if (currentThread() === thread) {
          reportError(ctx, error);
        }
      } finally {
        if (!switched && unusedMount !== null && (sessionFile === null || currentThread() === thread)) {
          await releaseJoinedCheckouts(cli, unusedMount.threadId, unusedMount.owner, ctx);
        }
        controller.abort();
        joining = false;
        if (!switched) {
          await Promise.allSettled([
            ...(sessionFile === null ? [] : [unlink(sessionFile)]),
            ...(statePath === null ? [] : [unlink(statePath)]),
          ]);
        }
      }
    },
  });

  pi.registerCommand("delta-login", {
    description: "Sign in to Delta without sharing this session",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        notify("Run delta auth login in a terminal to sign in.", "info", ctx);
        return;
      }
      if (await prepare(ctx)) {
        notify("Signed in to Delta.", "info", ctx);
      }
    },
  });

  pi.registerCommand("delta-logout", {
    description: "Sign out of the Delta app and remove its saved credentials",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        notify("Run delta auth logout in a terminal to sign out of the Delta app.", "info", ctx);
        return;
      }
      const signedOut = await runSetup(ctx, async (ui, signal) => {
        const confirmed = await ui.ask(
          "Sign out of the Delta app and remove its saved credentials? This affects other sessions using the same app.",
          "Sign out",
        );
        if (!confirmed || signal.aborted) return { ok: true, value: false };
        ui.progress("Signing out…");
        const result = await cli.logout(signal);
        if (!result.ok) return { ok: false, error: `Couldn't confirm sign-out. ${result.error.reason}` };
        return { ok: true, value: true };
      });
      if (signedOut) {
        notify("Signed out of Delta. Run /delta-login to sign back in.", "info", ctx);
      }
    },
  });

  pi.registerCommand("delta-setup", {
    description: "Configure automatic Delta syncing for this repo",
    handler: async (_args, ctx) => {
      const thread = currentThread();
      try {
        const result = await setupRepository(
          cli,
          ctx,
          () => currentThread() === thread,
          () => prepare(ctx),
        );
        if (currentThread() !== thread) return;
        if (!result.ok) {
          notify(result.error, "error", ctx);
        } else if (result.value !== null) {
          notify(result.value, "info", ctx);
        }
      } catch (error: unknown) {
        if (currentThread() === thread) {
          reportError(ctx, error);
        }
      }
    },
  });

  pi.registerCommand("delta-pause", {
    description: "Pause syncing this Pi session to Delta",
    handler: async (_args, ctx) => {
      pendingAutomaticShare = null;
      cancelSetup();
      currentThread()?.dispatch({ tag: "pause" }, ctx);
    },
  });

  pi.registerCommand("delta-resume", {
    description: "Resume syncing this Pi session to Delta",
    handler: async (_args, ctx) => {
      currentThread()?.dispatch({ tag: "resume" }, ctx);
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

      const thread = currentThread();
      if (thread === null) return;

      try {
        const directory = await repositoryRoot(resolveCheckoutPath(path, ctx.cwd));
        if (currentThread() !== thread) return;
        if (directory === null) {
          notify("That path isn't in a Git repository.", "warning", ctx);
          return;
        }

        thread.dispatch({ tag: "attach_checkout", directory }, ctx);
      } catch (error: unknown) {
        if (currentThread() === thread) {
          reportError(ctx, error);
        }
      }
    },
  });

  pi.registerCommand("delta-detach", {
    description: "Remove a repository from the Delta thread without deleting its files: /delta-detach [<name-or-path>]",
    handler: async (args, ctx) => {
      const thread = currentThread();
      if (thread === null) return;

      if (thread.joinedThread() !== null) {
        notifyNotice({ tag: "joined_checkouts_managed" }, ctx);
        return;
      }

      const target = args.trim();
      const directories = thread.checkoutDirectories();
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
        if (currentThread() !== thread) return;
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
      thread.dispatch({ tag: "detach_checkout", directory }, ctx);
    },
  });

  pi.registerCommand("delta-link", {
    description: "Show and copy the Delta link for this session",
    handler: async (_args, ctx) => {
      const thread = currentThread();
      if (thread === null) return;

      const link = thread.threadLink();
      if (!link.ok) {
        notifyNotice(link.error, ctx);
        return;
      }

      if (await copyThreadLink(link.value, ctx)) {
        notify(link.value, "info", ctx);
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
