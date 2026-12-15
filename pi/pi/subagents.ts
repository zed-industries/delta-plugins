import { watch } from "node:fs";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { entryId, producerId } from "../../core/ids.ts";
import type { ProducerId, ThreadId } from "../../core/ids.ts";
import { isNonEmptyString, isRecord } from "../../core/json.ts";
import type { DeltaCli } from "../../core/runtime/cli.ts";
import { inheritedBoundary, producerIdForBranch } from "../../core/session.ts";
import type { BranchRef, SavedSessionState } from "../../core/session.ts";
import { backoffDelayMs } from "../../core/thread.ts";
import type { SavedThreadState, ThreadOrigin } from "../../core/thread.ts";
import type { ParentCheckout } from "./checkout.ts";
import { findForkAnchor, forkPoint, HistoryIndex, localForkOrigin, ROOT } from "./history.ts";
import {
  activeParent,
  readSessionState,
  sessionStatePath,
  syncSignalPath,
  tryLockSession,
  writeSessionState,
} from "./session-state.ts";
import type { Child } from "./subagent-launches.ts";
import { boundThreadId, readSessionHeader, recordHistory } from "./thread.ts";
import { formatFailure, notify } from "./ui.ts";

type ChildOrigin = Extract<ThreadOrigin, { tag: "subagent" }>;

export function hasIndependentOrigin(saved: SavedSessionState | undefined): boolean {
  const root = saved?.root;
  return !!saved?.external || (!!root && (root.mode === "joined" || root.origin?.tag !== "subagent"));
}

export async function readPiFile(path: string, signal?: AbortSignal) {
  const text = await readFile(path, { encoding: "utf8", signal });
  const entries = parseSessionEntries(text.slice(0, text.lastIndexOf("\n") + 1));
  const header = entries[0];
  if (header?.type !== "session" || !isNonEmptyString(header.id))
    throw new Error("Pi's saved conversation has an invalid header.");
  // SessionManager.getBranch follows parent IDs without checking for cycles.
  const seen = new Set<string>();
  for (const entry of entries.slice(1)) {
    if (
      entry.type === "session" ||
      !isNonEmptyString(entry.id) ||
      seen.has(entry.id) ||
      (entry.parentId !== null && !seen.has(entry.parentId))
    )
      throw new Error("Pi's saved conversation has missing or conflicting entries.");
    seen.add(entry.id);
  }
  return SessionManager.inMemory(header.cwd, undefined, entries);
}

export function childState(id: ProducerId, origin: ChildOrigin): SavedSessionState {
  return { external: null, forks: {}, root: pendingRecording(id, origin) };
}

function pendingRecording(id: ProducerId, origin: ThreadOrigin): SavedThreadState {
  return {
    tag: "active",
    mode: "shared",
    origin,
    producerId: id,
    cursor: { entryId: null, sequence: 1 },
    binding: { tag: "pending", threadId: null },
    checkouts: {},
  };
}

// Workflow results may omit context. A Pi fork retains its parent's entry
// IDs, including metadata that doesn't correspond to a Delta transcript item.
function inheritedContext(
  child: Child,
  entries: readonly SessionEntry[],
  history: HistoryIndex,
  parent: ProducerId,
  cwd: string,
) {
  const end = entries.findLastIndex((entry) => history.hasEntry(entry.id));
  if (end < 0 && !child.inherited) return null;
  const boundary = entries[end];
  if (!boundary || entries.slice(0, end).some((entry) => !history.hasEntry(entry.id))) {
    throw new Error("The inherited conversation doesn't match the parent session's history.");
  }
  const producer = producerIdForBranch(parent, child.branch);
  const branch = history.entries(child.branch);
  const index = branch?.findIndex((entry) => entry.id === boundary.id) ?? -1;
  for (let i = index; branch && i >= 0; i--) {
    const entry = branch[i]!;
    const point = forkPoint(entry, producer, cwd);
    if (point) return { fork: { point, copiedThrough: entryId(boundary.id) }, anchor: entry.id };
  }
  throw new Error("There's no matching message in the parent session to fork from.");
}

export function belongsTo(state: SavedThreadState | null, parent: ThreadId): boolean {
  return state?.mode === "shared" && state.origin?.tag === "subagent" && state.origin.parentThreadId === parent;
}

/** The parent may publish its launch record or start sharing after child startup. */
export async function watchParentSync(
  parentFile: string,
  file: string,
  childEntries: readonly SessionEntry[],
  signal: AbortSignal,
  update: (origin: ChildOrigin | null, parents: readonly ParentCheckout[]) => Promise<void>,
  warn: (error: unknown) => void,
) {
  const lineage: (ParentCheckout & { child: Child })[] = [];
  let fork: ChildOrigin["fork"] = null;
  let waiting: { history: HistoryIndex; anchor: string } | null = null;
  let next: string | undefined = parentFile;
  let pending: { version: string; parent: SessionManager; history: HistoryIndex; ancestor?: string } | undefined;
  let watcher: ReturnType<typeof watch> | undefined;
  let lastError: string | undefined;
  let reading = false;
  let dirty = false;
  const states = new Map<ProducerId, { version: string; thread: SavedThreadState | undefined }>();

  function watchFiles(directory: string, names: Set<string>) {
    watcher?.close();
    watcher = undefined;
    try {
      watcher = watch(directory, { signal, persistent: false }, (_, name) => {
        if (!name || names.has(name)) {
          void refresh();
        }
      }).on("error", () => {
        watcher = undefined;
      });
    } catch {
      // The state directory may not exist before the first share.
    }
  }

  async function refresh() {
    if (signal.aborted) return;
    if (reading) {
      dirty = true;
      return;
    }
    reading = true;
    try {
      while (next) {
        const info = await stat(next, { bigint: true });
        const version = `${info.ino}:${info.size}:${info.mtimeNs}`;
        if (version !== pending?.version) {
          const parent = await readPiFile(next, signal);
          const state = await readSessionState(producerId(parent.getSessionId()));
          const history = new HistoryIndex(inheritedBoundary(state));
          history.update(parent.getEntries());
          const ancestor = hasIndependentOrigin(state) ? undefined : parent.getHeader()?.parentSession;
          pending = { version, parent, history, ancestor };
        }
        const { parent, history } = pending;
        const id = producerId(parent.getSessionId());
        if (lineage.some((entry) => entry.id === id)) throw new Error("The saved parent sessions form a loop.");
        const [child] = await history.launches.discover(next, id, signal, file);
        if (signal.aborted) return;
        if (!child) return;
        if (!lineage.length) {
          const inherited = inheritedContext(child, childEntries, history, id, parent.getCwd());
          if (inherited) {
            fork = inherited.fork;
            if (fork.point.tag === "recorded") {
              waiting = { history, anchor: inherited.anchor };
            }
          }
          childEntries = [];
        }
        lineage.push({ id, child, branch: child.branch, cwd: parent.getCwd(), directories: [] });
        file = next;
        next = pending.ancestor;
        pending = undefined;
        if (next) {
          watchFiles(dirname(next), new Set([basename(next)]));
        } else {
          watcher?.close();
          watcher = undefined;
        }
      }
      const immediate = lineage[0];
      if (!immediate) return;
      if (!watcher) {
        const path = waiting ? sessionStatePath : syncSignalPath;
        const names = new Set(lineage.map(({ id }) => basename(path(id))));
        const directory = dirname(path(immediate.id));
        await mkdir(directory, { recursive: true, mode: 0o700 });
        if (signal.aborted) return;
        watchFiles(directory, names);
      }
      let origin: ChildOrigin | null = null;
      for (const parent of lineage) {
        const { id, child } = parent;
        const info = await stat(sessionStatePath(id), { bigint: true }).catch((error: unknown) => {
          if (isRecord(error) && error.code === "ENOENT") return null;
          throw error;
        });
        if (!info) {
          states.delete(id);
          origin = null;
          break;
        }
        const version = `${info.ino}:${info.size}:${info.mtimeNs}`;
        let cached = states.get(id);
        if (cached?.version !== version) {
          const active = activeParent(await readSessionState(id), child.branch);
          parent.directories = Object.keys(active?.checkouts ?? {});
          cached = { version, thread: active?.thread };
          states.set(id, cached);
        }
        const { thread } = cached;
        const parentThreadId = boundThreadId(thread);
        if (!parentThreadId || !thread) {
          origin = null;
          break;
        }
        if (!origin && waiting) {
          const cursor = thread.cursor.entryId;
          if (!cursor) return;
          if (!waiting.history.hasEntry(cursor)) {
            waiting.history.update((await readPiFile(parentFile, signal)).getEntries());
          }
          if (!waiting.history.covers(cursor, waiting.anchor)) return;
          waiting = null;
          watcher?.close();
          watcher = undefined;
          dirty = true;
        }
        origin ??= { tag: "subagent", parentThreadId, name: child.agent, fork };
      }
      if (!signal.aborted) {
        await update(origin, lineage);
        lastError = undefined;
      }
    } catch (error) {
      if (!signal.aborted) {
        await update(null, lineage);
        if ((!isRecord(error) || error.code === undefined) && String(error) !== lastError) {
          lastError = String(error);
          warn(error);
        }
      }
    } finally {
      reading = false;
      if (dirty) {
        dirty = false;
        void refresh();
      }
    }
  }
  watchFiles(dirname(parentFile), new Set([basename(parentFile)]));
  await refresh();
  if (signal.aborted) return;
  const timer = setInterval(() => void refresh(), 15_000);
  timer.unref();
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

export class Backfill {
  readonly outcomes = new Map<
    string,
    {
      call: string;
      retryAt: number;
      attempt: number;
      retrying: string | null;
      stopped: Set<string | null>;
    }
  >();

  retrying: string[] = [];

  start(file: string, call: string) {
    const previous = this.outcomes.get(file);
    if (previous?.call === call) return previous;
    const outcome = { call, retryAt: 0, attempt: 0, retrying: null, stopped: new Set<string | null>() };
    this.outcomes.set(file, outcome);
    return outcome;
  }
}

/** Only completed tool results authorize backfill, never the absence of a session lock. */
export async function reconcileChildren(
  cli: DeltaCli,
  file: string,
  history: HistoryIndex,
  state: SavedSessionState,
  signal: AbortSignal,
  ctx: ExtensionContext,
  backfill: Backfill,
  ancestors = new Set<ProducerId>(),
  warnings = new Map<string, { agent: string; reason: string; branch: boolean; count: number }>(),
): Promise<number> {
  if (!state.root) return Infinity;
  const parentId = state.root.producerId;
  const lineage = new Set(ancestors).add(parentId);
  let nextRetry = Infinity;
  for (const child of await history.launches.discover(file, parentId, signal)) {
    if (signal.aborted) break;
    const call = child.completedCall;
    const thread = activeParent(state, child.branch)?.thread;
    const parentThreadId = boundThreadId(thread);
    if (call === null || !thread || !parentThreadId) {
      backfill.outcomes.delete(child.file);
      continue;
    }
    const outcome = backfill.start(child.file, call);
    if (outcome.retryAt > Date.now()) {
      nextRetry = Math.min(nextRetry, outcome.retryAt);
      continue;
    }
    outcome.retrying = null;
    const agent = stripVTControlCharacters(child.agent).replace(/\s+/g, " ");
    const retry = (reason: "waiting" | "failed") => {
      outcome.attempt++;
      if (reason === "failed" && outcome.attempt > 1) {
        outcome.retrying = agent;
      }
      outcome.retryAt = Date.now() + backoffDelayMs(outcome.attempt);
      nextRetry = Math.min(nextRetry, outcome.retryAt);
    };
    // A sibling's retry must not repeat a terminal failure. A new launch gets a fresh attempt.
    const warn = (reason: string, branch: string | null = null) => {
      if (signal.aborted || outcome.stopped.has(branch)) return;
      outcome.stopped.add(branch);
      const group = JSON.stringify([agent, !!branch, reason]);
      const existing = warnings.get(group);
      if (existing) {
        existing.count++;
      } else {
        warnings.set(group, { agent, reason, branch: !!branch, count: 1 });
      }
    };
    try {
      // Pi can store children elsewhere. Verify the reverse link before reading the transcript.
      const path = await realpath(child.file);
      const parent = await realpath(file);
      if (parent === path || !(await stat(path)).isFile()) continue;
      const header = await readSessionHeader(path, true);
      if (!header) throw new Error("Pi's saved conversation has an invalid header.");
      if (!header.parentSession || (await realpath(header.parentSession)) !== parent) continue;
      const id = producerId(header.id);
      if (lineage.has(id)) continue;
      const lock = await tryLockSession(id);
      if (lock === null) {
        retry("waiting");
        continue;
      }
      let saved;
      let source;
      let nested;
      let retryBranches;
      try {
        signal.throwIfAborted();
        source = await readPiFile(path, signal);
        if (source.getSessionId() !== id || source.getHeader()?.parentSession !== header.parentSession) continue;
        if (child.completedCall !== call) continue;
        const entries = source.getEntries();
        if (!entries.length) continue;
        const current = await readSessionState(id);
        signal.throwIfAborted();
        if (current && !belongsTo(current.root, parentThreadId)) continue;
        if (current) {
          saved = current;
        } else {
          const inherited = inheritedContext(child, entries, history, parentId, source.getCwd());
          const cursor = thread.cursor.entryId;
          if (inherited?.fork.point.tag === "recorded" && (!cursor || !history.covers(cursor, inherited.anchor))) {
            retry("waiting");
            continue;
          }
          saved = childState(id, { tag: "subagent", parentThreadId, name: child.agent, fork: inherited?.fork ?? null });
          await writeSessionState(id, saved);
        }
        if (saved.root?.tag !== "active" || saved.root.mode !== "shared") continue;
        nested = new HistoryIndex(inheritedBoundary(saved));
        nested.update(entries);
        if (nested.copiedThrough && !nested.hasEntry(nested.copiedThrough))
          throw new Error("Part of the conversation inherited from the parent is missing from Pi.");
        retryBranches = await recordChildTree(cli, source, nested, saved, signal, ctx.hasUI, outcome.stopped, warn);
      } finally {
        await lock.close();
      }
      const nestedRetry = await reconcileChildren(
        cli,
        child.file,
        nested,
        saved,
        signal,
        ctx,
        backfill,
        lineage,
        warnings,
      );
      nextRetry = Math.min(nextRetry, nestedRetry);
      if (signal.aborted) break;
      if (retryBranches) {
        retry("failed");
        outcome.retryAt = Math.min(outcome.retryAt, nestedRetry);
      } else {
        outcome.attempt = 0;
        outcome.retryAt = nestedRetry;
      }
    } catch (error) {
      if (signal.aborted) break;
      const code = isRecord(error) ? error.code : undefined;
      const missingTranscript = code === "ENOENT" && isRecord(error) && error.path === child.file;
      if (code && !missingTranscript && code !== "ENOTDIR") {
        retry("failed");
        continue;
      }
      warn(
        missingTranscript
          ? "Its saved conversation is no longer available in Pi."
          : error instanceof Error
            ? error.message
            : String(error),
      );
      outcome.retryAt = Infinity;
    }
  }
  if (!ancestors.size) {
    backfill.retrying = [...backfill.outcomes.values()].flatMap(({ retrying }) => (retrying ? [retrying] : []));
  }
  if (!ancestors.size && warnings.size) {
    const messages = [...warnings.values()].map(({ agent, reason, branch, count }) => {
      if (branch) return `${count === 1 ? "One branch" : `${count} branches`} of ${agent} couldn't sync. ${reason}`;
      return `Couldn't sync ${count === 1 ? agent : `${count} ${agent} conversations`}. ${reason}`;
    });
    notify(messages.join("\n"), "warning", ctx);
  }
  return history.launches.pending ? Math.min(nextRetry, Date.now() + 15_000) : nextRetry;
}

async function recordChildTree(
  cli: DeltaCli,
  source: SessionManager,
  history: HistoryIndex,
  saved: SavedSessionState,
  signal: AbortSignal,
  interactive: boolean,
  stopped: ReadonlySet<string | null>,
  warn: (reason: string, branch?: string) => void,
) {
  const root = producerId(source.getSessionId());
  const save = async (wakeChildren: boolean) => {
    await writeSessionState(root, saved, wakeChildren);
  };
  let retry = false;
  async function record(branch: BranchRef, state: SavedThreadState | null) {
    if (state?.tag !== "active" || state.mode !== "shared") return;
    if (state.origin.tag !== (branch.tag === "root" ? "subagent" : "fork")) return;
    const error = await recordHistory(cli, state, history.entries(branch)!, source.getCwd(), signal, save);
    if (error?.retryable) {
      retry = true;
    } else if (error) {
      warn(
        formatFailure(error, null, { subagent: true, interactive }),
        branch.tag === "fork" ? branch.firstEntry : undefined,
      );
    }
  }

  if (!stopped.has(null)) {
    await record(ROOT, saved.root);
  }
  // Pi stores parents before descendants, so each anchor has already had a chance to sync.
  for (const { firstEntry, splitAfter } of history.history.forks) {
    signal.throwIfAborted();
    if (stopped.has(firstEntry)) continue;
    const branch = { tag: "fork" as const, firstEntry };
    let state = saved.forks[firstEntry];
    if (!state) {
      const anchor = findForkAnchor(source, history, splitAfter);
      if (!anchor) {
        warn("There's no matching message in Delta to fork from.", firstEntry);
        continue;
      }
      const parent = activeParent(saved, anchor.branch)?.thread;
      if (!parent) continue;
      const origin = localForkOrigin(history, anchor, boundThreadId(parent), parent.cursor.entryId);
      if (!origin) continue;
      state = pendingRecording(producerIdForBranch(root, branch), { tag: "fork", fork: origin });
      saved.forks[firstEntry] = state;
      await save(false);
    }
    await record(branch, state);
  }
  return retry;
}
