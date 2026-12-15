import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { sep } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LeaseId, ProducerId, WorktreeRef } from "../../core/ids.ts";
import { isRecord } from "../../core/json.ts";
import type { DeltaCli } from "../../core/runtime/cli.ts";
import type { BranchRef } from "../../core/session.ts";
import type { CommandError, Effect, Result } from "../../core/thread.ts";
import { gitCheckout, readRepositorySettings, settingsAtRoot } from "./sharing.ts";
import { activeParent, readSessionState } from "./session-state.ts";
import { startCliStream } from "./cli-stream.ts";

type CheckoutEffect = Extract<Effect, { tag: "connect_checkout" }>;

export type ParentCheckout = {
  id: ProducerId;
  branch: BranchRef;
  cwd: string;
  directories: string[];
};

export type ChildCheckout = {
  directory: string;
  common: string;
  shared: ParentCheckout | null;
  // Both the live directory and its linked sources must still be the same
  // directories when we check their policies again after asynchronous work.
  identities: ReadonlyMap<string, string>;
};

async function directoryId(path: string) {
  const info = await stat(path, { bigint: true });
  return `${info.dev}:${info.ino}`;
}

// Only a live child can identify its checkout. A historical path may now
// belong to an entirely different run.
export async function discoverCheckout(
  ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">,
  parents: readonly ParentCheckout[] | undefined,
  signal: AbortSignal,
): Promise<Result<ChildCheckout | null, CommandError>> {
  try {
    if (!ctx.isProjectTrusted()) return refused("Pi hasn't trusted this project.");
    if (!parents?.length) return refused("The parent session's checkout information is unavailable.");
    const cwd = await realpath(ctx.cwd);
    const child = await gitCheckout(cwd, signal);
    if (!child) return { ok: true, value: null };
    const { root: directory, common } = child;
    const identities = new Map([[directory, await directoryId(directory)]]);
    const candidates = new Map<string, ParentCheckout>();
    for (const parent of parents) {
      const parentCwd = await realpath(parent.cwd);
      for (const path of [parentCwd, ...parent.directories]) {
        if (!candidates.has(path)) {
          candidates.set(path, parent);
        }
      }
    }
    // Probe each distinct path once, with a cap on concurrent Git processes.
    // Consume results in ancestry order so the closest owner wins.
    const paths = [...candidates.keys()];
    let shared: ParentCheckout | null = null;
    const parallelism = 4;
    for (let i = 0; i < paths.length; i += parallelism) {
      signal.throwIfAborted();
      const batch = paths.slice(i, i + parallelism);
      const results = await Promise.allSettled(
        batch.map((path) => (path === cwd || path === directory ? Promise.resolve(child) : gitCheckout(path, signal))),
      );
      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") throw result.reason;
        const source = result.value;
        const path = batch[index]!;
        const parent = candidates.get(path)!;
        if (!source) {
          if (parents.some((owner) => owner.directories.includes(path)))
            return refused(`The parent session's checkout at ${displayPath(path)} is no longer a Git repository.`);
          continue;
        }
        if (source.root === directory) {
          shared ??= parent;
        } else if (source.common === common && !identities.has(source.root)) {
          identities.set(source.root, await directoryId(source.root));
        }
      }
    }
    return { ok: true, value: { directory, common, shared, identities } };
  } catch (error) {
    return checkoutError(error, ctx.cwd);
  }
}

async function parentReference(parent: ParentCheckout, directory: string): Promise<Result<WorktreeRef, CommandError>> {
  const state = await readSessionState(parent.id);
  const owner = activeParent(state, parent.branch);
  if (!owner) return refused("The parent session isn't syncing.");
  const checkout = owner.checkouts[directory];
  if (!checkout || "detach" in checkout) {
    return {
      ok: false,
      error: { code: "parent_files_off", retryable: false, reason: "The parent session isn't syncing these files." },
    };
  }
  if (!checkout.reference?.includes("#t=")) {
    return {
      ok: false,
      error: { code: "checkout_pending", retryable: true, reason: "Waiting for the parent's checkout." },
    };
  }
  return { ok: true, value: checkout.reference };
}

export async function findOrCreateWorktreeRef(
  cli: DeltaCli,
  effect: CheckoutEffect,
  ctx: ExtensionContext,
  signal: AbortSignal,
  child?: ChildCheckout,
): Promise<Result<WorktreeRef, CommandError>> {
  const {
    checkout: { directory },
    organizationId,
  } = effect;
  const approved = await checkCheckoutPolicy(directory, organizationId, ctx, signal, child);
  if (!approved.ok) return approved;

  if (approved.value) return { ok: true, value: approved.value };
  return cli.findOrCreateCheckoutWorktree(directory, organizationId, signal);
}

export async function mountWorktree(
  cli: DeltaCli,
  effect: CheckoutEffect,
  reference: WorktreeRef,
  ctx: ExtensionContext,
  signal: AbortSignal,
  child: ChildCheckout | undefined,
  onMounted: (leaseId: LeaseId) => void,
  isClosing: () => boolean,
): Promise<Result<{ reference: WorktreeRef; ended: Promise<CommandError> }, CommandError>> {
  const {
    threadId,
    checkout: { directory },
    organizationId,
  } = effect;
  const approved = await checkCheckoutPolicy(directory, organizationId, ctx, signal, child, reference);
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
  onMounted(mounted.value.leaseId);

  const { reference: exact } = mounted.value;
  if (effect.ensureAttachment || !effect.worktrees.includes(exact)) {
    // The initial scan may take a while. Recheck policy before making the worktree visible.
    const beforeAttach = await checkCheckoutPolicy(directory, organizationId, ctx, signal, child, exact);
    // Keep the mount alive for release, but never begin a new attachment during shutdown.
    if (isClosing()) return mounted;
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
  child?: ChildCheckout,
  reference?: WorktreeRef,
): Promise<Result<WorktreeRef | null, CommandError>> {
  if (!ctx.isProjectTrusted()) return refused("Pi hasn't trusted this project.");

  try {
    if (child && child.directory !== directory) return refused("This subagent is no longer using that checkout.");
    for (const path of child?.identities.keys() ?? [directory]) {
      if (child) {
        if ((await directoryId(path)) !== child.identities.get(path))
          return refused(`The checkout at ${displayPath(path)} was replaced.`);
        const current = await gitCheckout(path, signal);
        if (current?.root !== path || current.common !== child.common)
          return refused(`The repository at ${displayPath(path)} changed.`);
      }
      const repo = child ? await settingsAtRoot(path) : await readRepositorySettings(path, signal);
      if (repo === null) return refused(`${displayPath(path)} is no longer a Git repository.`);
      if (repo.root !== path) return refused(`The repository at ${displayPath(path)} moved.`);

      const { threads } = repo.settings;
      if (threads !== undefined) {
        const settings = displayPath(repo.path);
        if (!isRecord(threads)) return refused(`Invalid ${settings}: threads must be an object.`);

        const { organization } = threads;
        if (organization !== undefined && (typeof organization !== "string" || !organization.trim())) {
          return refused(`Invalid ${settings}: threads.organization must be a nonempty organization ID.`);
        }
        if (typeof organization === "string" && organization.trim() !== organizationId) {
          return refused(`${settings} requires a different Delta organization.`);
        }
      }
    }

    if (child?.shared) {
      const parent = await parentReference(child.shared, directory);
      if (!parent.ok) return parent;
      if (reference && reference !== parent.value)
        return refused("The parent session switched to a different checkout.");
      signal.throwIfAborted();
      return parent;
    }
    signal.throwIfAborted();
    return { ok: true, value: null };
  } catch (error: unknown) {
    return checkoutError(error, child?.directory);
  }
}

function displayPath(path: string) {
  const home = homedir();
  return path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

function checkoutError(error: unknown, childDirectory?: string): Result<never, CommandError> {
  const reason = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
  // Missing metadata or a parent path can recover. Never adopt a replacement
  // after observing that the child's own working directory disappeared.
  if (
    isRecord(cause) &&
    (cause.code === "ENOTDIR" || (cause.code === "ENOENT" && childDirectory && cause.path === childDirectory))
  )
    return refused(reason);
  // Git exits with a numeric status. Filesystem errors and subprocess timeouts
  // can heal; malformed settings and explicit refusals require a user change.
  if (isRecord(cause) && (cause.code !== undefined || cause.killed === true)) {
    return { ok: false, error: { code: "checkout_unavailable", reason, retryable: true } };
  }
  return refused(reason);
}

function refused(reason: string): Result<never, CommandError> {
  return { ok: false, error: { code: "checkout_refused", retryable: false, reason } };
}
