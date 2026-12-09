import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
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
  const {
    checkout: { directory },
    publication: { organizationId },
  } = effect;
  const approved = await checkCheckoutPolicy(directory, organizationId, ctx, signal);
  if (!approved.ok) return approved;

  return cli.findOrCreateCheckoutWorktree(directory, organizationId, signal);
}

export async function mountWorktree(
  cli: DeltaCli,
  effect: CheckoutEffect,
  reference: WorktreeRef,
  ctx: ExtensionContext,
  signal: AbortSignal,
): Promise<Result<{ reference: WorktreeRef; ended: Promise<CommandError> }, CommandError>> {
  const {
    threadId,
    checkout: { directory },
    publication: { organizationId },
  } = effect;
  const approved = await checkCheckoutPolicy(directory, organizationId, ctx, signal);
  if (!approved.ok) return approved;

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 60_000);
  timer.unref();
  const mounted = await cli
    .mountExistingCheckout(
      { directory, reference, threadId },
      startCliStream,
      AbortSignal.any([signal, deadline.signal]),
    )
    .finally(() => clearTimeout(timer));
  if (deadline.signal.aborted) {
    return {
      ok: false,
      error: { code: "checkout_timeout", reason: "Delta hasn't finished connecting this repository.", retryable: true },
    };
  }
  if (!mounted.ok) return mounted;

  const { reference: exact } = mounted.value;
  if (effect.ensureAttachment || !effect.worktrees.includes(exact)) {
    // The initial scan may take a while. Recheck policy before making the worktree visible.
    const beforeAttach = await checkCheckoutPolicy(directory, organizationId, ctx, signal);
    if (!beforeAttach.ok) return beforeAttach;

    const result = await cli.attachWorktree(threadId, exact, signal);
    if (!result.ok) return result;
  }
  return mounted;
}

async function checkCheckoutPolicy(
  directory: string,
  organizationId: string,
  ctx: ExtensionContext,
  signal: AbortSignal,
): Promise<Result<void, CommandError>> {
  if (!ctx.isProjectTrusted()) return refused("Pi hasn't trusted this project.");

  try {
    const repo = await readRepositorySettings(directory, signal);
    if (repo === null) return refused("Pi isn't in a Git repository.");
    if (repo.root !== directory) return refused("The repository is no longer at the path Pi selected.");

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
    return { ok: true, value: undefined };
  } catch (error: unknown) {
    return refused(error instanceof Error ? error.message : String(error));
  }
}

function refused(reason: string): Result<never, CommandError> {
  return { ok: false, error: { code: "checkout_refused", retryable: false, reason } };
}
