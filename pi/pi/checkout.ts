import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesWorktreeRef } from "../core/ids.ts";
import type { WorktreeRef } from "../core/ids.ts";
import { isRecord } from "../core/json.ts";
import type { DeltaCli } from "../core/runtime/cli.ts";
import type { CommandError, Effect, Result } from "../core/session.ts";
import { readRepositorySettings } from "./sharing.ts";
import { startCliStream } from "./cli-stream.ts";

type CheckoutEffect = Extract<Effect, { tag: "connect_checkout" }>;

export async function findOrCreateWorktreeRef(
  cli: DeltaCli,
  effect: CheckoutEffect,
  ctx: ExtensionContext,
  signal: AbortSignal,
): Promise<Result<WorktreeRef, CommandError>> {
  const inspected = await inspectCheckout(cli, effect, ctx, signal);
  if (!inspected.ok) return inspected;

  const { attached, bindings } = inspected.value;
  const [bound] = bindings;
  if (bound !== undefined) {
    if (bindings.length !== 1 || !attached.has(bound)) {
      return refused("This copy of the repository already has a Delta worktree outside this thread.");
    }
    return { ok: true, value: bound };
  }
  return cli.createWorktree(effect.checkout.directory, effect.publication.organizationId, signal);
}

export async function mountWorktree(
  cli: DeltaCli,
  effect: CheckoutEffect,
  reference: WorktreeRef,
  ctx: ExtensionContext,
  signal: AbortSignal,
): Promise<Result<{ reference: WorktreeRef; ended: Promise<CommandError> }, CommandError>> {
  const inspected = await inspectCheckout(cli, effect, ctx, signal);
  if (!inspected.ok) return inspected;

  const { attached, bindings } = inspected.value;
  if (bindings.some((bound) => !matchesWorktreeRef(reference, bound))) {
    return refused("This copy of the repository is bound to another Delta worktree. Pi won't replace it.");
  }

  const {
    threadId,
    checkout: { directory },
    publication: { organizationId },
  } = effect;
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
  if (!attached.has(exact)) {
    // The initial scan may take a while. Recheck policy before making the worktree visible.
    const beforeAttach = await approvedCheckout(directory, organizationId, ctx, signal);
    if (!beforeAttach.ok) return beforeAttach;
    if (beforeAttach.value !== directory) return refused("The saved repository is no longer at the same path.");

    const result = await cli.attachWorktree(threadId, exact, signal);
    if (!result.ok) return result;
  }
  return mounted;
}

async function inspectCheckout(
  cli: DeltaCli,
  { checkout: { directory }, publication, threadId, producerId }: CheckoutEffect,
  ctx: ExtensionContext,
  signal: AbortSignal,
): Promise<Result<{ attached: ReadonlySet<WorktreeRef>; bindings: readonly WorktreeRef[] }, CommandError>> {
  const approved = await approvedCheckout(directory, publication.organizationId, ctx, signal);
  if (!approved.ok) return approved;
  if (directory !== approved.value) {
    return refused("The repository is no longer at the path Pi selected.");
  }

  const attached = await cli.listThreadWorktrees(threadId, producerId, publication, signal);
  if (!attached.ok) return attached;

  const bindings = await cli.listWorktreesForDirectory(directory, signal);
  return bindings.ok ? { ok: true, value: { attached: attached.value, bindings: bindings.value } } : bindings;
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
