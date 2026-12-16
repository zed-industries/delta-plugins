import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { producerId } from "../../core/ids.ts";
import { DeltaCli } from "../../core/runtime/cli.ts";
import type { MountedThread, ProcessOutput, RunProcessOptions } from "../../core/runtime/cli.ts";
import { CliContractError, CliSetup } from "../../core/runtime/setup.ts";
import { checkUpdate, installUpdate } from "../../core/runtime/update.ts";
import { startCliStream } from "./cli-stream.ts";
import { writeJoinedSession } from "./join.ts";
import { REMOTE_MESSAGE_TYPE } from "./remote.ts";
import { registerRemoteContext } from "./remote-context.ts";
import { DeltaPiSession } from "./session.ts";
import { readSessionState, sessionStatePath, writeSessionState } from "./session-state.ts";
import { parseShareArgs, repositoryPublication, repositoryRoot, setupRepository } from "./sharing.ts";
import { observeLaunch } from "./subagent-launches.ts";
import { hasIndependentOrigin, watchParentSync } from "./subagents.ts";
import { prepareJoinedResume, readSessionHeader, releaseJoinedCheckouts } from "./thread.ts";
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

  let session: DeltaPiSession | null = null;
  let child: { controller: AbortController; ready: Promise<void> } | null = null;
  const launches = new Map<string, Set<string>>();
  let unsubscribe: (() => void) | undefined;
  const currentThread = () => session?.current ?? null;
  let pendingAutomaticShare: DeltaPiThread | null = null;
  let joining: AbortController | null = null;
  let preparing: AbortController | null = null;
  let updateCheck: AbortController | null = null;
  let updating = false;
  let updateView = new AbortController();

  function showUpdate(ctx: ExtensionContext, message?: string) {
    ctx.ui.setWidget("delta-update", message ? [`◌ Delta · ${message}`] : undefined, { placement: "aboveEditor" });
  }

  async function checkAtStartup(ctx: ExtensionContext) {
    const controller = new AbortController();
    updateCheck = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    try {
      const path = await setup.resolve();
      if (!path || signal.aborted) return;
      const version = await checkUpdate(runProcess, path, "pi", signal);
      if (version && !signal.aborted) {
        session?.setUpdateAvailable(true, ctx);
      }
    } catch (error) {
      // An optional check must never interrupt a prompt or trigger installation.
      if (!signal.aborted && error instanceof CliContractError) {
        notify(error.message, "warning", ctx);
      }
    }
  }

  async function updateDelta(ctx: ExtensionContext) {
    if (updating || preparing) {
      notify("Delta setup or an update is already in progress.", "info", ctx);
      return;
    }
    updateCheck?.abort();
    session?.setUpdateAvailable(false, ctx);
    updating = true;
    const { signal } = updateView;
    const progress = (message?: string) => {
      if (!signal.aborted) {
        showUpdate(ctx, message);
      }
    };
    try {
      progress("Checking for updates…");
      const path = await setup.resolveForUpdate();
      if (signal.aborted) return;
      if (!path) throw new Error("Run /delta-login to install Delta first.");
      const result = await installUpdate(runProcess, path, "pi", process.platform === "win32", progress);
      if (result.tag === "updated") {
        setup.invalidate();
      }
      if (signal.aborted) return;
      switch (result.tag) {
        case "current":
          notify(`Version ${result.version} is already up to date.`, "info", ctx);
          break;
        case "updated":
          notify(
            `Updated to ${result.version}.${result.restart ? " Restart Windows to finish installation." : ""}`,
            "info",
            ctx,
          );
          break;
        case "unsupported":
          notify(result.message, "warning", ctx);
          break;
        case "available":
          notify(`Version ${result.version} is available but wasn't installed.`, "warning", ctx);
          break;
      }
    } catch (error) {
      if (!signal.aborted) {
        notify(`Couldn't update Delta. ${error instanceof Error ? error.message : String(error)}`, "error", ctx);
      }
    } finally {
      updating = false;
      progress();
    }
  }

  async function prepare(ctx: ExtensionContext): Promise<boolean> {
    if (!ctx.hasUI) return true;
    return runSetup(ctx, (ui, signal) => setup.prepare(ui, signal));
  }

  async function runSetup(ctx: ExtensionContext, action: CliSetup["prepare"]): Promise<boolean> {
    if (updating) {
      notify("Delta is updating. Try again when it finishes.", "info", ctx);
      return false;
    }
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
    updateView = new AbortController();
    launches.clear();
    cancelSetup();
    pendingAutomaticShare = null;
    unsubscribe?.();
    const complete = pi.events.on("subagent:async-complete", () => session?.backfillSubagents(ctx));
    const terminal = pi.events.on("subagent:process-terminal", () => session?.backfillSubagents(ctx));
    unsubscribe = () => {
      complete();
      terminal();
    };
    child?.controller.abort();
    child = null;
    await session?.close(ctx);
    session = null;
    const parent = ctx.sessionManager.getHeader()?.parentSession;
    const file = ctx.sessionManager.getSessionFile();
    let forked = event.reason === "fork";
    if (parent && file && !forked) {
      // Foreground children share the parent's argv. Only honor --fork for
      // the session it actually names, not for every descendant.
      const index = process.argv.indexOf("--fork");
      const target = index >= 0 && event.reason === "startup" ? process.argv[index + 1] : undefined;
      if (target) {
        forked =
          resolve(target) === resolve(parent) || (await readSessionHeader(parent))?.id.startsWith(target) === true;
      }
    }
    if (parent && file && !forked) {
      let saved;
      try {
        saved = await readSessionState(producerId(ctx.sessionManager.getSessionId()));
      } catch (error) {
        reportError(ctx, error);
        return;
      }
      if (hasIndependentOrigin(saved)) {
        session = await DeltaPiSession.start(cli, pi, ctx, false);
        return;
      }
      const controller = new AbortController();
      const { signal } = controller;
      let ready!: () => void;
      child = {
        controller,
        ready: new Promise<void>((resolve) => {
          ready = resolve;
        }),
      };
      const discovery = watchParentSync(
        parent,
        file,
        ctx.sessionManager.getEntries(),
        signal,
        async (origin, parents) => {
          if (signal.aborted) return;
          if (!origin) {
            ready();
            const previous = session;
            session = null;
            previous?.finishTurn(true, ctx);
            await previous?.close(ctx);
            return;
          }
          if (session) return;
          const opened = await DeltaPiSession.start(cli, pi, ctx, false, origin, parents);
          if (signal.aborted) {
            await opened?.close(ctx);
            return;
          }
          session = opened;
          ready();
          if (!ctx.isIdle()) {
            opened?.startTurn(ctx);
          }
        },
        (error) =>
          notify(
            `Couldn't sync this subagent with its parent session. ${error instanceof Error ? error.message : String(error)}`,
            "warning",
            ctx,
          ),
      );
      pi.events.emit("subagent:acknowledge-extension", { id: "delta" });
      // A new child can catch up from Pi. Only a resume needs a chance
      // to receive collaborator messages before its first model request.
      if (saved?.root) {
        await Promise.race([discovery, sleep(1500, undefined, { ref: false })]);
      }
      return;
    }
    if (!parent && process.env.PI_SUBAGENT_RUNNER_PID === String(process.pid)) return;
    session = await DeltaPiSession.start(cli, pi, ctx, forked);
    if (session && ctx.hasUI && !parent && event.reason === "startup" && !updateCheck && !updating) {
      void checkAtStartup(ctx);
    }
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
    joining?.abort();
    updateCheck?.abort();
    updateView.abort();
    if (ctx.hasUI) {
      showUpdate(ctx);
    }
    launches.clear();
    cancelSetup();
    pendingAutomaticShare = null;
    unsubscribe?.();
    // pi-subagents may delete the checkout after five seconds in session_shutdown.
    const deadline = performance.now() + 4500;
    if (child) {
      await Promise.race([child.ready, sleep(600, undefined, { ref: false })]);
      child.controller.abort();
      await session?.flushChildTurns(deadline);
    }
    await session?.close(ctx, deadline);
    session = null;
  });

  // TODO: Include _meta.delta live-turn telemetry and generate post-turn search summaries.
  // Read saved history; message_end runs before Pi saves the final message.
  const recordSavedMessages = (_event: unknown, ctx: ExtensionContext) => session?.checkMessages(ctx);
  pi.on("message_start", recordSavedMessages);
  pi.on("context", recordSavedMessages);
  registerRemoteContext(pi, () => currentThread()?.connection);
  pi.on("tool_execution_start", (event, ctx) => {
    recordSavedMessages(event, ctx);
    if (event.parentToolCallId === undefined) {
      session?.startEditCapture(event.toolCallId, event.toolName);
    }
  });
  pi.on("tool_execution_end", (event, ctx) => {
    session?.stopEditCapture(event.toolCallId);
    if (event.toolName === "subagent") {
      launches.delete(event.toolCallId);
      session?.setPendingAgents(event.toolCallId, [], ctx);
    }
  });
  pi.on("tool_execution_update", (event, ctx) => {
    if (event.toolName !== "subagent") return;
    try {
      const seen = launches.get(event.toolCallId) ?? new Set<string>();
      launches.set(event.toolCallId, seen);
      const pending = observeLaunch(pi, event.toolCallId, event.partialResult, seen);
      session?.setPendingAgents(event.toolCallId, pending, ctx);
    } catch (error) {
      reportError(ctx, error);
    }
  });
  pi.on("turn_end", (event, ctx) => {
    recordSavedMessages(event, ctx);
    if (event.toolResults.some((result) => result.toolName === "subagent")) {
      session?.backfillSubagents(ctx);
    }
  });
  pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
    currentThread()?.prepareContext(systemPromptOptions, ctx);
  });
  pi.on("agent_start", (_event, ctx) => session?.startTurn(ctx));
  pi.on("agent_settled", (event, ctx) => {
    launches.clear();
    session?.finishTurn(event.aborted, ctx);
  });
  pi.on("session_tree", (event, ctx) => session?.select(ctx, event.oldLeafId));
  pi.on("session_info_changed", recordSavedMessages);

  // TODO: Add /delta-unshare and /delta-org.
  pi.registerCommand("delta-share", {
    description: "Share this session and its files or invite people: /delta-share [<email>…]",
    handler: async (input, ctx) => {
      const parsed = parseShareArgs(input);
      if (!parsed.ok) {
        notify(parsed.error, "error", ctx);
        return;
      }
      pendingAutomaticShare = null;
      if (child && !session) {
        // A reopened, unshared Pi fork can have a parent header but no
        // launch record. Only an explicit share may start a new root.
        const id = producerId(ctx.sessionManager.getSessionId());
        try {
          if (await readSessionState(id)) {
            notify("This subagent syncs with its parent session.", "info", ctx);
            return;
          }
        } catch (error) {
          reportError(ctx, error);
          return;
        }
        if (session || !child || ctx.sessionManager.getSessionId() !== id) return;
        child.controller.abort();
        child = null;
        session = await DeltaPiSession.start(cli, pi, ctx, false);
      }
      const thread = currentThread();
      if (thread === null) return;

      if (!ctx.sessionManager.getSessionFile()) {
        notify(
          "This session doesn't save history (started with --no-session). Start Pi without --no-session to sync to Delta.",
          "error",
          ctx,
        );
        return;
      }

      const share = () =>
        thread.dispatch(
          { tag: "choose_destination", producerId: producerId(ctx.sessionManager.getSessionId()), ...parsed.value },
          ctx,
        );
      const plan = thread.planShare(parsed.value.publication !== null);
      if (!plan.ok) {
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
      const controller = new AbortController();
      joining = controller;
      const progress = (message: string) => {
        if (ctx.hasUI && !controller.signal.aborted) {
          showSetupProgress(ctx, message, undefined, "delta-join");
        }
      };
      let sessionFile: string | null = null;
      let statePath: string | null = null;
      let unusedMount: MountedThread | null = null;
      let switched = false;

      try {
        if (!(await prepare(ctx)) || controller.signal.aborted) return;
        const currentJoined = thread.joinedThread();
        if (currentJoined !== null && (target === currentJoined.threadId || target === currentJoined.url)) {
          thread.dispatch({ tag: "resume" }, ctx);
          return;
        }
        progress("Joining Delta thread…");
        const owner = randomUUID();
        const mounted = await cli.mountThread(target, owner, { join: true }, startCliStream, controller.signal);
        if (mounted.ok) {
          unusedMount = mounted.value;
        }
        if (controller.signal.aborted || currentThread() !== thread) return;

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
        const root = producerId(manager.getSessionId());
        statePath = sessionStatePath(root);
        await writeSessionState(root, {
          external: null,
          forks: {},
          root: {
            tag: "active",
            mode: "joined",
            checkouts: {},
            producerId: root,
            threadId,
            url: null,
            cursor: { entryId: null, sequence: 1 },
            owner,
          },
        });
        sessionFile = await writeJoinedSession(cli, threadId, manager, controller.signal, progress);
        if (controller.signal.aborted || currentThread() !== thread) return;
        if (!ctx.isIdle()) {
          notify("Pi started a turn. Run /delta-join again when it finishes.", "warning", ctx);
          return;
        }

        // Keep this initial mount open while Pi switches; session_start opens its own mount connection before returning.
        progress("Opening Pi session…");
        joining = null;
        const { cancelled } = await ctx.switchSession(sessionFile, {
          withSession: async (joined) => {
            if (joined.hasUI) {
              showSetupProgress(joined, null, undefined, "delta-join");
            }
          },
        });
        switched = !cancelled;
      } catch (error: unknown) {
        if (!controller.signal.aborted && currentThread() === thread) {
          reportError(ctx, error);
        }
      } finally {
        if (!switched && currentThread() === thread && ctx.hasUI) {
          showSetupProgress(ctx, null, undefined, "delta-join");
        }
        if (!switched && unusedMount !== null) {
          await releaseJoinedCheckouts(cli, unusedMount.threadId, unusedMount.owner, ctx);
        }
        controller.abort();
        if (joining === controller) {
          joining = null;
        }
        if (!switched) {
          await Promise.allSettled([
            ...(sessionFile === null ? [] : [unlink(sessionFile)]),
            ...(statePath === null ? [] : [unlink(statePath)]),
          ]);
        }
      }
    },
  });

  pi.registerCommand("delta-update", {
    description: "Update the Delta app and CLI",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        notify("Open Pi interactively to update Delta.", "warning", ctx);
        return;
      }
      void updateDelta(ctx);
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
      joining?.abort();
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
    description: "List repositories or remove one from the Delta thread: /delta-detach [<name-or-path>]",
    handler: async (args, ctx) => {
      const thread = currentThread();
      if (thread === null) return;

      const target = args.trim();
      const checkouts = thread.checkouts();
      if (!target) {
        const lines = checkouts.map(({ name, directory }) => (name ? `${name}: ${directory}` : directory));
        notify(lines.length ? `Checkouts:\n${lines.join("\n")}` : "This session has no checkouts.", "info", ctx);
        return;
      }

      let directory: string | undefined;
      if (/[\\/]/.test(target) || [".", "..", "~"].includes(target) || isAbsolute(target)) {
        const path = resolveCheckoutPath(target, ctx.cwd);
        // A deleted checkout can still be detached by its recorded path.
        const canonical = await realpath(path).catch(() => path);
        if (currentThread() !== thread) return;
        const directories = checkouts.map((item) => item.directory);
        directory = containingCheckout(canonical, directories) ?? containingCheckout(path, directories);
      } else {
        const matches = checkouts
          .filter((item) => item.name === target || basename(item.directory) === target)
          .map((item) => item.directory);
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
      // Delta can reclaim a temporary checkout on detach, even with --keep-checkouts.
      if (thread.joinedThread() && containingCheckout(ctx.cwd, [directory])) {
        notify(
          "Pi is running in this joined checkout. Detach it from another session after leaving this one.",
          "warning",
          ctx,
        );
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
    if (options.onStderrLine && child.stderr) {
      createInterface({ input: child.stderr }).on("line", options.onStderrLine);
    }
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
