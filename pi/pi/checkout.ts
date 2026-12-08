import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesWorktreeRef } from "../core/ids.ts";
import type { WorktreeRef } from "../core/ids.ts";
import { isRecord } from "../core/json.ts";
import type { DeltaCli } from "../core/runtime/cli.ts";
import type { CommandError, Effect, Result } from "../core/session.ts";
import { readRepositorySettings } from "./sharing.ts";
import { startCliStream } from "./cli-stream.ts";

export async function openCheckout(
  cli: DeltaCli,
  effect: Extract<Effect, { tag: "open_checkout" }>,
  ctx: ExtensionContext,
  signal: AbortSignal,
): Promise<Result<{ reference: WorktreeRef; ended: Promise<CommandError> | null }, CommandError>> {
  const { checkout, publication, threadId, producerId } = effect;
  const { organizationId } = publication;
  const approved = await approvedCheckout(checkout.directory, organizationId, ctx, signal);
  if (!approved.ok) return approved;

  const { reference } = checkout;
  const directory = approved.value;
  if (directory !== checkout.directory) {
    return refused("The repository is no longer at the path Pi selected.");
  }

  const thread = await cli.checkoutThread(threadId, producerId, publication, signal);
  if (!thread.ok) return thread;

  const bindings = await cli.boundWorktrees(directory, signal);
  if (!bindings.ok) return bindings;

  if (reference === null) {
    const [bound] = bindings.value;
    if (bound !== undefined) {
      if (bindings.value.length !== 1 || !thread.value.has(bound)) {
        return refused("This copy of the repository already has a Delta worktree outside this thread.");
      }
      return { ok: true, value: { reference: bound, ended: null } };
    }
    const created = await cli.createWorktree(directory, organizationId, signal);
    return created.ok ? { ok: true, value: { reference: created.value, ended: null } } : created;
  }
  if (bindings.value.some((bound) => !matchesWorktreeRef(reference, bound))) {
    return refused("This copy of the repository is bound to another Delta worktree. Pi won't replace it.");
  }

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 60_000);
  timer.unref();
  const mounted = await cli
    .mountExistingCheckout({ directory, reference }, startCliStream, AbortSignal.any([signal, deadline.signal]))
    .finally(() => clearTimeout(timer));
  if (deadline.signal.aborted) {
    return {
      ok: false,
      error: { code: "checkout_timeout", reason: "Delta hasn't finished connecting this repository.", retryable: true },
    };
  }
  if (!mounted.ok) return mounted;

  const { reference: exact } = mounted.value;
  if (!thread.value.has(exact)) {
    // The initial scan may take a while. Recheck policy before making the worktree visible.
    const beforeAttach = await approvedCheckout(directory, organizationId, ctx, signal);
    if (!beforeAttach.ok) return beforeAttach;
    if (beforeAttach.value !== directory) return refused("The saved repository is no longer at the same path.");

    const attached = await cli.attachWorktree(threadId, exact, signal);
    if (!attached.ok) return attached;
  }
  return mounted;
}

async function approvedCheckout(
  cwd: string,
  organizationId: string,
  ctx: ExtensionContext,
  signal: AbortSignal,
): Promise<Result<string, CommandError>> {
  if (!ctx.isProjectTrusted()) return refused("Pi hasn't trusted this project.");

  try {
    const repo = await readRepositorySettings(cwd, signal);
    if (repo === null) return refused("Pi isn't in a Git repository.");

    const { threads } = repo.settings;
    if (threads !== undefined) {
      if (!isRecord(threads)) return refused("`threads` in .delta/settings.json must be an object.");

      const { organization } = threads;
      if (organization !== undefined && (typeof organization !== "string" || !organization.trim())) {
        return refused("`threads.organization` in .delta/settings.json must be a nonempty organization ID.");
      }
      if (typeof organization === "string" && organization.trim() !== organizationId) {
        return refused("The repository's .delta/settings.json names a different Delta organization.");
      }
    }

    signal.throwIfAborted();
    return { ok: true, value: repo.root };
  } catch (error: unknown) {
    return refused(error instanceof Error ? error.message : String(error));
  }
}

function refused(reason: string): Result<never, CommandError> {
  return { ok: false, error: { code: "checkout_refused", retryable: false, reason } };
}
