import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { getAgentDir, parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { producerId, threadId } from "../../core/ids.ts";
import type { ProducerId, ThreadId } from "../../core/ids.ts";
import { isNonEmptyString, isRecord } from "../../core/json.ts";
import type { DeltaCli, RecordedChild } from "../../core/runtime/cli.ts";
import { parseRecordingCursor } from "../../core/thread.ts";
import type { RecordingCursor, RemoteMessage } from "../../core/thread.ts";
import { startCliStream } from "./cli-stream.ts";
import { remoteDeliveryKey, remoteMessageEntry, remoteMessageKeys } from "./remote.ts";
import { writeStateFile } from "./session-state.ts";
import { advanceCursor, sequenceEntries, translateEntries } from "./transcript.ts";
import { notify } from "./ui.ts";

export const CHILD_ENTRY = "delta-recorded-child";
const POLL_MS = 350;
const RETRY_MS = 2_000;

type ChildSource =
  { tag: "foreground"; path: string; agent: string } | { tag: "background"; path: string; runId: string };

export type SavedChild = ChildSource & { parent: ProducerId };

/** Mirrors saved child entries without running inside the child's Pi session. */
export class ChildRecordings {
  #children = new Map<string, Child>();
  #stop = new AbortController();
  #active = new Map<ProducerId, { parent: ProducerId; abort: AbortController }>();

  constructor(
    private readonly cli: DeltaCli,
    private readonly parentFile: string,
    private readonly parentThread: (producer: ProducerId) => ThreadId | null,
  ) {}

  observe(saved: SavedChild, ended: boolean, warn: (reason: string) => void): void {
    if (this.#stop.signal.aborted) return;
    let child = this.#children.get(saved.path);
    if (child !== undefined) {
      if (!ended || child.ended) return;
      child.ended = true;
      if (child.pass.tag === "waiting") {
        clearTimeout(child.pass.timer);
        child.pass = { tag: "idle" };
      }
    } else {
      child = {
        saved,
        ended,
        lastError: null,
        caughtUp: null,
        pass: { tag: "idle" },
      };
      this.#children.set(saved.path, child);
    }
    this.#poll(child, warn);
  }

  cancelPaused(): void {
    for (const { parent, abort } of this.#active.values()) {
      if (this.parentThread(parent) === null) {
        abort.abort();
      }
    }
  }

  async close(): Promise<void> {
    this.#stop.abort();
    const pending: Promise<void>[] = [];
    for (const { pass } of this.#children.values()) {
      if (pass.tag === "waiting") {
        clearTimeout(pass.timer);
      } else if (pass.tag === "recording") {
        pending.push(pass.done);
      }
    }
    await Promise.all(pending);
  }

  #poll(child: Child, warn: (reason: string) => void): void {
    if (this.#stop.signal.aborted || child.pass.tag !== "idle") return;
    const ended = child.ended;
    const done = this.#record(child, ended)
      .then((delay) => {
        child.lastError = null;
        return ended !== child.ended ? 0 : delay;
      })
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        if (!this.#stop.signal.aborted && child.lastError !== reason) {
          warn(reason);
        }
        child.lastError = reason;
        return RETRY_MS;
      })
      .then((delay) => {
        if (delay === null || this.#stop.signal.aborted) {
          this.#children.delete(child.saved.path);
          return;
        }

        const timer = setTimeout(() => {
          child.pass = { tag: "idle" };
          this.#poll(child, warn);
        }, delay);
        child.pass = { tag: "waiting", timer };
        timer.unref();
      });
    child.pass = { tag: "recording", done };
  }

  async #record(child: Child, ended: boolean): Promise<number | null> {
    let path: string;
    let agent: string;
    let resumed = false;
    if (child.saved.tag === "background") {
      const status = await readOptional(child.saved.path);
      if (status === null) return POLL_MS;
      const row: unknown = JSON.parse(status);
      if (!isRecord(row) || row.runId !== child.saved.runId) return null;
      const step: unknown = Array.isArray(row.steps) && row.steps.length === 1 ? row.steps[0] : null;
      if (!isRecord(step) || step.context === "fork" || row.context === "fork") return null;
      ended = row.state !== "running" && row.state !== "queued";
      resumed = isNonEmptyString(row.revivedFrom);
      if (!resumed && step.context !== "fresh" && row.context !== "fresh") return ended ? null : POLL_MS;
      const file = step.sessionFile ?? row.sessionFile;
      if (!isNonEmptyString(file) || !isAbsolute(file) || !isNonEmptyString(step.agent)) {
        return ended ? null : POLL_MS;
      }
      path = file;
      agent = step.agent;
    } else {
      path = child.saved.path;
      agent = child.saved.agent;
    }

    let text: string;
    let revision: string;
    try {
      const file = await stat(path);
      revision = `${path}:${file.ino}:${file.size}:${file.mtimeMs}`;
      if (child.caughtUp === revision) return ended ? null : POLL_MS;
      text = await readFile(path, "utf8");
    } catch (error: unknown) {
      if (isRecord(error) && error.code === "ENOENT") return ended ? null : POLL_MS;
      throw error;
    }

    // Pi can still be writing the last line. Only record complete disk entries.
    const parsed = parseSessionEntries(text.slice(0, text.lastIndexOf("\n") + 1));
    const header = parsed[0];
    if (header?.type !== "session") return ended ? null : POLL_MS;
    if (!header.parentSession || (await realpath(header.parentSession)) !== (await realpath(this.parentFile))) {
      return null;
    }
    const producer = producerId(header.id);
    if (this.#active.has(producer)) return POLL_MS;
    const op = { parent: child.saved.parent, abort: new AbortController() };
    this.#active.set(producer, op);
    const signal = AbortSignal.any([this.#stop.signal, op.abort.signal]);
    try {
      let binding = await readChildBinding(producer);
      if (resumed && binding === null) return ended ? null : POLL_MS;
      op.parent = binding?.parent ?? child.saved.parent;
      const parent = this.parentThread(op.parent);
      if (parent === null || signal.aborted) return RETRY_MS;

      const entries = SessionManager.inMemory(header.cwd, undefined, parsed).getBranch();
      const cursor = binding?.cursor ?? { entryId: null, sequence: 1 };
      const start = cursor.entryId === null ? 0 : entries.findIndex(({ id }) => id === cursor.entryId) + 1;
      if (start === 0 && cursor.entryId !== null) throw new Error("the recorded child history is missing");

      if (binding === null) {
        const created = await this.cli.createChild(parent, producer, agent, signal);
        if (signal.aborted) return RETRY_MS;
        if (!created.ok) throw new Error(`couldn't create the child thread: ${created.error.reason}`);
        binding = { parent: op.parent, ...created.value, cursor };
        await writeStateFile(childBindingPath(producer), binding);
      }
      if (signal.aborted) return RETRY_MS;

      // Child run hooks are not installed; record saved history without claiming a Delta turn.
      const { records } = sequenceEntries(translateEntries(entries, start, header.cwd), cursor);
      const outcome = await this.cli.appendRecords(binding, producer, records, signal);
      const next = advanceCursor(cursor, records, outcome.acknowledged);
      if (next !== cursor) {
        await writeStateFile(childBindingPath(producer), { ...binding, cursor: next });
      }
      if (signal.aborted) return RETRY_MS;
      if (outcome.error !== null) throw new Error(`couldn't record the child thread: ${outcome.error.reason}`);
      child.caughtUp = revision;
      return ended ? null : POLL_MS;
    } finally {
      this.#active.delete(producer);
    }
  }
}

type Child = {
  saved: SavedChild;
  ended: boolean;
  lastError: string | null;
  caughtUp: string | null;
  pass:
    | { tag: "idle" }
    | { tag: "waiting"; timer: ReturnType<typeof setTimeout> }
    | { tag: "recording"; done: Promise<void> };
};

type ChildBinding = RecordedChild & { parent: ProducerId; cursor: RecordingCursor };

function childBindingPath(producer: ProducerId): string {
  return join(getAgentDir(), "delta", "children", `${encodeURIComponent(producer)}.json`);
}

async function readChildBinding(producer: ProducerId): Promise<ChildBinding | null> {
  const raw = await readOptional(childBindingPath(producer));
  if (raw === null) return null;
  const data: unknown = JSON.parse(raw);
  if (
    !isRecord(data) ||
    !isNonEmptyString(data.parent) ||
    !isNonEmptyString(data.threadId) ||
    !isNonEmptyString(data.reference)
  ) {
    throw new Error("saved child thread binding is invalid");
  }
  const cursor = parseRecordingCursor(data.cursor);
  if (!cursor.ok || cursor.value.turn !== undefined) throw new Error("saved child transcript cursor is invalid");
  return {
    parent: producerId(data.parent),
    threadId: threadId(data.threadId),
    reference: data.reference,
    cursor: cursor.value,
  };
}

/** Imports Delta's finished messages while the resumed child owns its own session. */
export async function importChildMessages(cli: DeltaCli, pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
  try {
    if (!ctx.sessionManager.getHeader()?.parentSession) return;

    const producer = producerId(ctx.sessionManager.getSessionId());
    const binding = await readChildBinding(producer);
    if (binding === null) return;

    const stop = new AbortController();
    const timeout = AbortSignal.timeout(1_500);
    const messages = new Map<string, Extract<RemoteMessage, { tag: "message" }>>();
    let complete = false;
    const error = await cli.watchThread(
      binding,
      producer,
      startCliStream,
      AbortSignal.any([stop.signal, timeout]),
      (update) => {
        if (update.tag === "remote_message" && update.message.tag === "message") {
          messages.set(remoteDeliveryKey(update.message), update.message);
        } else if (update.tag === "live") {
          complete = true;
          stop.abort();
        }
      },
    );
    if (!complete) throw new Error(timeout.aborted ? "Delta didn't answer in time" : error.reason);

    const existing = remoteMessageKeys(ctx.sessionManager.getBranch());
    for (const [id, message] of messages) {
      if (!existing.has(id)) {
        pi.sendMessage(remoteMessageEntry(message), { triggerTurn: false });
      }
    }
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    notify(`Couldn't read Delta's messages for this subagent (${reason}).`, "warning", ctx);
  }
}

export function readSavedChild(value: unknown): SavedChild | null {
  if (!isRecord(value) || !isNonEmptyString(value.parent) || !isNonEmptyString(value.path) || !isAbsolute(value.path)) {
    return null;
  }
  const parent = producerId(value.parent);
  if (value.tag === "foreground" && isNonEmptyString(value.agent)) {
    return { parent, tag: "foreground", path: value.path, agent: value.agent };
  }
  if (value.tag === "background" && isNonEmptyString(value.runId)) {
    return { parent, tag: "background", path: value.path, runId: value.runId };
  }
  return null;
}

export function childSource(result: unknown): ChildSource | null {
  if (!isRecord(result) || !isRecord(result.details) || result.details.mode !== "single") return null;
  const { asyncDir, asyncId, context, results, progress } = result.details;
  if (isNonEmptyString(asyncDir) && isAbsolute(asyncDir) && isNonEmptyString(asyncId) && context !== "fork") {
    return { tag: "background", path: join(asyncDir, "status.json"), runId: asyncId };
  }
  const row: unknown = Array.isArray(results) && results.length === 1 ? results[0] : null;
  if (!isRecord(row) || row.context !== "fresh" || !isNonEmptyString(row.agent)) return null;
  const info: unknown = Array.isArray(progress) && progress.length === 1 ? progress[0] : null;
  const path = (isRecord(info) ? info.sessionFile : undefined) ?? row.sessionFile;
  return isNonEmptyString(path) && isAbsolute(path) ? { tag: "foreground", path, agent: row.agent } : null;
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error: unknown) {
    if (isRecord(error) && error.code === "ENOENT") return null;
    throw error;
  }
}
