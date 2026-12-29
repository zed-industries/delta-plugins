import { leaseId, matchesWorktreeRef, threadId, worktreeRef } from "../ids.ts";
import type { LeaseId, ProducerId, ThreadId, WorktreeRef } from "../ids.ts";
import { isNonEmptyString, isPositiveSafeInt, isRecord } from "../json.ts";
import { readLandMetadata } from "../land-result.ts";
import { CliContractError } from "./setup.ts";
import { OVERSIZED_TRUNCATION_NOTICE } from "../thread.ts";
import type {
  CommandError,
  Invitation,
  MountedCheckout,
  RemoteMessage,
  RemoteOutputBlock,
  Result,
  ThreadOrigin,
  WatchUpdate,
} from "../thread.ts";

// TODO: Add share/unshare and CLI update methods.
export class DeltaCli {
  #source: ProducerSource;
  #producerName: string;
  #runProcess: RunProcess;
  #resolveExecutable: () => Promise<string | null>;
  #worktreeChanges = new Map<ThreadId, Promise<Result<void, CommandError>>>();

  constructor(options: DeltaCliOptions) {
    this.#source = options.source;
    this.#producerName = options.producerName;
    this.#runProcess = options.runProcess;
    this.#resolveExecutable = options.resolveExecutable ?? (async () => "delta");
  }

  async logout(signal: AbortSignal): Promise<Result<void, CommandError>> {
    return parseOutput(await this.#run(["auth", "logout"], signal), (value) =>
      value.status === "signed_out" ? { ok: true, value: undefined } : null,
    );
  }

  async listOrganizations(signal?: AbortSignal): Promise<Result<Organization[], CommandError>> {
    return parseOutput(await this.#run(["org", "list"], signal), (value) => {
      const organizations: unknown = value.organizations;
      if (!Array.isArray(organizations) || !organizations.every(isOrganization)) return null;
      return { ok: true, value: organizations };
    });
  }

  async createThread(
    producer: ProducerId,
    origin: ThreadOrigin,
    signal: AbortSignal,
  ): Promise<Result<ThreadId, CommandError>> {
    const args = ["thread", "create", "--source", this.#source, "--external-id", producer];
    switch (origin.tag) {
      case "root":
        args.push("--organization", origin.publication.organizationId, "--visibility", origin.publication.visibility);
        break;

      case "subagent":
      case "fork": {
        const child = origin.tag === "fork" ? origin.fork : origin;
        args.push("--parent", child.parentThreadId);
        const name = child.name?.trim();
        if (name) {
          args.push("--name", name);
        }
        const { fork } = origin;
        if (!fork) break;
        switch (fork.point.tag) {
          case "recorded":
            args.push("--fork-after", fork.point.after, "--fork-external-id", fork.point.externalId);
            break;

          case "watch_item":
            args.push("--fork-after-item", fork.point.itemId);
            break;
        }
        if (origin.tag === "subagent") {
          args.push("--agent-spawned", "--no-worktrees");
        } else if (origin.fork.withoutWorktrees) {
          args.push("--no-worktrees");
        }
        break;
      }
    }

    const output = await this.#run(args, signal);
    return parseOutput(output, (value) =>
      value.operation === "created" && isNonEmptyString(value.thread_id) && typeof value.created === "boolean"
        ? { ok: true, value: threadId(value.thread_id) }
        : null,
    );
  }

  async invite(
    thread: ThreadId,
    emails: readonly string[],
    signal: AbortSignal,
  ): Promise<Result<Invitation[], CommandError>> {
    const output = await this.#run(["thread", "invite", thread, "--", ...emails], signal);
    return parseOutput(output, (value) => {
      if (value.operation !== "invited" || value.thread_id !== thread || !Array.isArray(value.results)) return null;

      const pending = new Set(emails.map((email) => email.toLowerCase()));
      const results: Invitation[] = [];
      for (const entry of value.results) {
        if (!isRecord(entry) || !isNonEmptyString(entry.email) || !pending.delete(entry.email.toLowerCase()))
          return null;
        if (entry.status === "invited") {
          results.push({ email: entry.email, failure: null });
        } else if (entry.status === "failed" && isNonEmptyString(entry.message)) {
          results.push({ email: entry.email, failure: entry.message });
        } else {
          return null;
        }
      }
      return pending.size ? null : { ok: true, value: results };
    });
  }

  async findOrCreateCheckoutWorktree(
    directory: string,
    organizationId: string,
    signal: AbortSignal,
  ): Promise<Result<WorktreeRef, CommandError>> {
    const output = await this.#run(
      ["worktree", "create", directory, "--reuse-checkout", "--organization", organizationId],
      signal,
    );
    return parseOutput(output, (value) =>
      (value.operation === "created" || value.operation === "reused") && isNonEmptyString(value.reference)
        ? { ok: true, value: worktreeRef(value.reference) }
        : null,
    );
  }

  attachWorktree(thread: ThreadId, reference: WorktreeRef, signal: AbortSignal): Promise<Result<void, CommandError>> {
    return this.#changeThreadWorktree("attach", thread, reference, signal);
  }

  detachWorktree(thread: ThreadId, reference: WorktreeRef, signal: AbortSignal): Promise<Result<void, CommandError>> {
    return this.#changeThreadWorktree("detach", thread, reference, signal);
  }

  async #changeThreadWorktree(
    operation: "attach" | "detach",
    thread: ThreadId,
    reference: WorktreeRef,
    signal: AbortSignal,
  ): Promise<Result<void, CommandError>> {
    const previous = this.#worktreeChanges.get(thread);
    const request = (async () => {
      // Once sent, let the bounded command settle before another change to this
      // thread. Killing its CLI would not tell us whether Delta applied it.
      await previous?.catch(() => {});
      signal.throwIfAborted();
      const output = await this.#run(["worktree", operation, reference, "--thread", thread]);
      return parseOutput(output, (value) =>
        value.operation === `${operation}ed` && value.thread_id === thread && value.reference === reference
          ? { ok: true, value: undefined }
          : null,
      );
    })();
    this.#worktreeChanges.set(thread, request);
    try {
      return await request;
    } finally {
      if (this.#worktreeChanges.get(thread) === request) {
        this.#worktreeChanges.delete(thread);
      }
    }
  }

  async mountExistingCheckout(
    { reference, directory, threadId }: { reference: WorktreeRef; directory: string; threadId: ThreadId },
    startProcess: StartCliStream,
    signal: AbortSignal,
  ): Promise<Result<{ reference: WorktreeRef; leaseId: LeaseId; ended: Promise<CommandError> }, CommandError>> {
    const executable = await this.#resolve(signal);
    if (typeof executable !== "string") return { ok: false, error: processError(executable) };
    const process = startProcess(
      [executable, "--json", "worktree", "mount", reference, directory, "--existing-checkout", "--thread", threadId],
      { env: { DELTA_CLI_INTEGRATION: this.#source }, signal },
    );
    const value = tryParseJson(await process.firstLine);
    if (
      isRecord(value) &&
      value.operation === "mounted" &&
      value.directory === directory &&
      isNonEmptyString(value.reference) &&
      matchesWorktreeRef(reference, worktreeRef(value.reference))
    ) {
      if (!isNonEmptyString(value.lease_id)) {
        return {
          ok: false,
          error: {
            code: "missing_lease",
            reason: "Update Delta to a build with checkout lease support (recording contract 16).",
            retryable: false,
          },
        };
      }
      const ended = process.exited.then((output) => mountExitError(output));
      return { ok: true, value: { reference: worktreeRef(value.reference), leaseId: leaseId(value.lease_id), ended } };
    }

    // Failures before readiness can be pretty-printed JSON; parse the complete output.
    return { ok: false, error: mountExitError(await process.exited) };
  }

  async releaseCheckout(leaseId: LeaseId, signal: AbortSignal): Promise<Result<boolean, CommandError>> {
    return parseOutput(await this.#run(["worktree", "release", leaseId], signal), (value) =>
      value.operation === "released" && value.lease_id === leaseId && typeof value.stopped === "boolean"
        ? { ok: true, value: value.stopped }
        : null,
    );
  }

  async mountThread(
    locator: string,
    owner: string,
    options: { join: boolean },
    startProcess: StartCliStream,
    signal: AbortSignal,
  ): Promise<Result<MountedThread, CommandError>> {
    const executable = await this.#resolve(signal);
    if (typeof executable !== "string") return { ok: false, error: processError(executable) };
    const argv = [executable, "--json", "thread", "mount", locator, "--owner", owner];
    if (options.join) {
      argv.push("--join");
    }
    argv.push("--keep-checkouts");

    const process = startProcess(argv, { env: { DELTA_CLI_INTEGRATION: this.#source }, signal });
    const value = tryParseJson(await process.firstLine);
    if (
      isRecord(value) &&
      value.operation === "mounted" &&
      isNonEmptyString(value.thread_id) &&
      value.owner === owner &&
      isNonEmptyString(value.directory) &&
      Array.isArray(value.worktrees)
    ) {
      const worktrees: MountedThread["worktrees"] = [];
      let valid = true;
      for (const item of value.worktrees as unknown[]) {
        if (
          !isRecord(item) ||
          !isNonEmptyString(item.reference) ||
          !isNonEmptyString(item.name) ||
          !isNonEmptyString(item.directory)
        ) {
          valid = false;
          break;
        }
        worktrees.push({ reference: worktreeRef(item.reference), name: item.name, directory: item.directory });
      }
      if (valid) {
        const ended = process.exited.then((output) => mountExitError(output));
        return {
          ok: true,
          value: { threadId: threadId(value.thread_id), owner, directory: value.directory, worktrees, ended },
        };
      }
    }

    return { ok: false, error: mountExitError(await process.exited) };
  }

  async releaseThreadCheckouts(
    thread: ThreadId,
    owner: string,
    signal: AbortSignal,
  ): Promise<Result<void, CommandError>> {
    const output = await this.#run(["thread", "release-checkouts", thread, "--owner", owner], signal);
    return parseOutput(output, (value) =>
      value.operation === "checkouts_released" && value.thread_id === thread && value.owner === owner
        ? { ok: true, value: undefined }
        : null,
    );
  }

  async watchThread(
    thread: ThreadId,
    producer: ProducerId,
    startProcess: StartCliStream,
    signal: AbortSignal,
    onUpdate: (update: WatchUpdate) => void,
    forkedFrom: ThreadId | null = null,
  ): Promise<CommandError> {
    let ready = false;
    let ownsTurn = false;
    let error: CommandError | null = null;
    const stop = new AbortController();
    // Keep items and comments in watch order while coalescing updates by ID.
    let snapshot = forkedFrom === null ? null : new Map<string, ForkSnapshotEntry>();

    // Hide this producer's own records without joining as a participant.
    const executable = await this.#resolve(signal);
    if (typeof executable !== "string") return processError(executable);
    const argv = [executable, "--json", "thread", "watch", thread, "--source", this.#source, "--external-id", producer];
    const { exited } = startProcess(argv, {
      env: { DELTA_CLI_INTEGRATION: this.#source },
      signal: AbortSignal.any([signal, stop.signal]),
      startupTimeoutMs: COMMAND_TIMEOUT_MS,
      onLine: (line) => {
        if (signal.aborted || stop.signal.aborted) return;

        const parsed = tryParseJson(line);
        const frame = isRecord(parsed) ? parsed : null;
        if (isRecord(frame?.error)) {
          error = parseErrorEnvelope(frame.error);
          stop.abort();
          return;
        }

        if (!ready) {
          ready = frame?.type === "ready" && frame.thread_id === thread;
          if (!ready) {
            error = {
              code: "invalid_watch",
              retryable: false,
              reason: "Delta didn't open the requested activity stream.",
            };
            stop.abort();
            return;
          }
        } else if (frame?.type === "ready") {
          return;
        }

        if (frame === null) return;

        if (snapshot !== null) {
          if (frame.type === "item" && isRecord(frame.item)) {
            const { item } = frame;
            if (!isNonEmptyString(item.id)) return;
            const content = isRecord(item.content) ? item.content : null;
            const afterId = isNonEmptyString(item.after_id) ? item.after_id : null;
            const isForkOrigin =
              item.kind === "subthread_event" && content?.event === "forked-from" && content.thread_id === forkedFrom;
            snapshot.set(`item:${item.id}`, { tag: "item", afterId, isForkOrigin, update: parseWatchUpdate(frame) });
            return;
          }

          if (frame.type === "comment" && isRecord(frame.comment)) {
            const { comment } = frame;
            if (!isNonEmptyString(comment.id)) return;
            const update = parseWatchUpdate(frame);
            if (update !== null) {
              const deliveredWith = isNonEmptyString(comment.delivered_with) ? comment.delivered_with : null;
              snapshot.set(`comment:${comment.id}`, { tag: "comment", deliveredWith, update });
            }
            return;
          }

          if ((frame.type === "remove" || frame.type === "comment.remove") && isNonEmptyString(frame.id)) {
            const kind = frame.type === "remove" ? "item" : "comment";
            snapshot.delete(`${kind}:${frame.id}`);
            return;
          }

          if (frame.type === "live") {
            const inherited = inheritedSnapshotItems(snapshot);
            for (const [key, entry] of snapshot) {
              const itemKey =
                entry.tag === "item" ? key : entry.deliveredWith === null ? null : `item:${entry.deliveredWith}`;
              if (entry.update !== null && (itemKey === null || !inherited.has(itemKey))) {
                onUpdate(entry.update);
              }
            }
            snapshot = null;
          }
        }

        // The same person can also prompt from Delta. Only the producer's
        // own claim, not the user's name, identifies a local turn.
        if (frame.type === "ready" || frame.type === "producer.turn") {
          const claim = frame.type === "ready" && isRecord(frame.producer) ? frame.producer.turn : frame;
          ownsTurn = isRecord(claim) && claim.status === "running";
          if (ownsTurn && frame.type === "producer.turn") {
            onUpdate({ tag: "turn", turn: null });
          }
        }
        const update = parseWatchUpdate(frame);
        if (update?.tag === "turn" && ownsTurn) return;
        if (update !== null) {
          onUpdate(update);
        }
      },
    });

    const output = await exited;
    if (error !== null) return error;
    if (output.tag !== "exited") return processError(output);

    return {
      code: "watch_disconnected",
      retryable: true,
      reason: output.stderr.trim() || "Delta stopped sending thread activity.",
    };
  }

  async captureEdits(
    thread: ThreadId,
    producer: ProducerId,
    toolCallId: string,
    boundary: { tag: "start" | "stop"; at: number },
  ): Promise<Result<void, CommandError>> {
    const output = await this.#run([
      "thread",
      "capture",
      boundary.tag,
      thread,
      "--source",
      this.#source,
      "--external-id",
      producer,
      "--tool-call-id",
      toolCallId,
      boundary.tag === "start" ? "--started-at" : "--ended-at",
      String(boundary.at),
    ]);
    return parseOutput(output, (value) =>
      value.operation === "capture" &&
      value.thread_id === thread &&
      value.tool_call_id === toolCallId &&
      typeof value.capturing === "boolean"
        ? { ok: true, value: undefined }
        : null,
    );
  }

  // TODO: Support turn/thread search summary envelopes and compactions in delta thread append.
  async appendRecords(
    thread: ThreadId,
    producer: ProducerId,
    records: readonly AppendRecord[],
    signal: AbortSignal,
  ): Promise<AppendBatchResult> {
    if (records.length === 0) return { acknowledged: 0, error: null };

    const argv = [
      "thread",
      "append",
      thread,
      "--source",
      this.#source,
      "--external-id",
      producer,
      "--producer-name",
      this.#producerName,
      "--acknowledge",
      "local",
    ];

    let acknowledged = 0;
    const fencedTurns = new Set<number>();
    const resultFor = (error: CommandError | null): AppendBatchResult => ({
      acknowledged,
      ...(fencedTurns.size > 0 ? { fencedTurns: [...fencedTurns] } : {}),
      error,
    });

    for (const batch of batchRecords(records)) {
      if (signal.aborted) {
        return resultFor(processError({ tag: "aborted" }));
      }

      const output = await this.#run(argv, signal, batch.stdin);
      const result = parseAppendOutput(output, thread, batch.records);
      acknowledged += result.acknowledged;
      for (const turn of result.fencedTurns ?? []) {
        fencedTurns.add(turn);
      }

      if (result.error !== null) {
        return resultFor(result.error);
      }
    }

    return resultFor(null);
  }

  async #resolve(signal?: AbortSignal): Promise<string | Exclude<ProcessOutput, { tag: "exited" }>> {
    try {
      if (signal?.aborted) return { tag: "aborted" };
      const path = await this.#resolveExecutable();
      if (signal?.aborted) return { tag: "aborted" };
      return path ?? { tag: "not_found" };
    } catch (error) {
      if (error instanceof CliContractError) return { tag: "incompatible", reason: error.message };
      return { tag: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async #run(args: string[], signal?: AbortSignal, stdin?: string): Promise<ProcessOutput> {
    const executable = await this.#resolve(signal);
    if (typeof executable !== "string") return executable;
    return this.#runProcess([executable, "--json", ...args], {
      env: { DELTA_CLI_INTEGRATION: this.#source },
      timeoutMs: COMMAND_TIMEOUT_MS,
      signal,
      stdin,
    });
  }
}

export type MountedThread = {
  threadId: ThreadId;
  owner: string;
  directory: string;
  worktrees: MountedCheckout[];
  ended: Promise<CommandError>;
};

export type DeltaCliOptions = {
  source: ProducerSource;
  producerName: string;
  runProcess: RunProcess;
  resolveExecutable?: () => Promise<string | null>;
};

export type ProducerSource = "pi" | "claude-code";
export type RunProcess = (argv: string[], options: RunProcessOptions) => Promise<ProcessOutput>;

export type StartCliStream = (
  argv: string[],
  options: {
    env: Record<string, string>;
    signal: AbortSignal;
    startupTimeoutMs?: number;
    onLine?: (line: string) => void;
  },
) => { firstLine: Promise<string>; exited: Promise<ProcessOutput> };

export type RunProcessOptions = {
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  stdin?: string;
  onStderrLine?: (line: string) => void;
};

export type ProcessOutput =
  | { tag: "exited"; exitCode: number | null; stdout: string; stderr: string }
  | { tag: "not_found" }
  | { tag: "aborted" }
  | { tag: "incompatible"; reason: string }
  | { tag: "failed"; reason: string };

export type ContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export type ToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "other";

export type ToolLocation = {
  path: string;
  line?: number;
};

export type ToolCallContent =
  | { type: "content"; content: ContentBlock }
  | {
      type: "diff";
      changes: { operation: "add" | "modify" | "delete"; path: string }[];
      patch?: { format: "git_patch"; text: string };
    };

export type RecordingUpdate =
  | { sessionUpdate: "user_message" | "agent_message" | "agent_thought"; messageId: string; content: ContentBlock[] }
  | {
      sessionUpdate: "tool_call_update";
      toolCallId: string;
      name?: string;
      title?: string;
      kind?: ToolKind;
      status: "in_progress" | "completed" | "failed";
      rawInput?: unknown;
      rawOutput?: unknown;
      content?: ToolCallContent[];
      locations?: ToolLocation[];
    }
  | { sessionUpdate: "session_info_update"; title: string }
  | { sessionUpdate: "state_update"; state: "running" }
  | ({ sessionUpdate: "state_update"; state: "idle" } & (
      | { stopReason?: Exclude<RecordedStopReason, "error"> }
      | { stopReason: "error"; error: { code: number; message: string } }
    ));

export type RecordedStopReason = "end_turn" | "cancelled" | "max_tokens" | "error";

export type AppendRecord = {
  readonly sequence: number;
  readonly update: RecordingUpdate;
} & (
  | { readonly turnSequence: number; readonly historical?: never }
  | { readonly turnSequence?: never; readonly historical?: true }
);

type AppendBatchResult = {
  readonly acknowledged: number;
  readonly fencedTurns?: readonly number[];
  readonly error: CommandError | null;
};

export type Organization = { id: string; name: string; current: boolean };

const COMMAND_TIMEOUT_MS = 30_000;
const MAX_BATCH_RECORDS = 128;
const MAX_BATCH_BYTES = 2_000_000;
// Keep serialized JSONL lines comfortably below Delta's 16 MiB per-record hard limit.
const MAX_RECORD_BYTES = 15 * 1024 * 1024;
const OVERSIZED_IMAGE_NOTICE = "[Image omitted: exceeds Delta's size limit]";

const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

function* batchRecords(records: readonly AppendRecord[]): Generator<{ records: AppendRecord[]; stdin: string }> {
  let current: AppendRecord[] = [];
  let stdin = "";
  let bytes = 0;

  for (const record of records) {
    const line = serializeRecord(record);
    const lineBytes = utf8ByteLength(line);

    if (current.length > 0 && (current.length >= MAX_BATCH_RECORDS || bytes + lineBytes > MAX_BATCH_BYTES)) {
      yield { records: current, stdin };
      current = [];
      stdin = "";
      bytes = 0;
    }

    current.push(record);
    stdin += line;
    bytes += lineBytes;
  }

  if (current.length > 0) {
    yield { records: current, stdin };
  }
}

function serializeRecord(record: AppendRecord): string {
  const { sequence, turnSequence, historical, update } = record;
  // Classify before shrinking: an oversized result can lose its diff.
  const activity = turnSequence === undefined ? undefined : activityKind(update);
  const delta = activity && { work_origin: "external_agent", interaction_surface: "cli", activity_kind: activity };
  const format = (value: RecordingUpdate) => {
    const update = delta ? { ...value, _meta: { delta } } : value;
    // JSON.stringify leaves DEL raw, but `delta thread append` rejects it as a control character.
    const json = JSON.stringify({ schemaVersion: 1, sequence, turnSequence, historical, update });
    return `${json.replaceAll("\u007f", "\\u007f")}\n`;
  };
  const line = format(update);
  if (utf8ByteLength(line) <= MAX_RECORD_BYTES) return line;

  return format(shrinkUpdate(update, (candidate) => utf8ByteLength(format(candidate)) <= MAX_RECORD_BYTES));
}

function activityKind(update: RecordingUpdate) {
  switch (update.sessionUpdate) {
    case "user_message":
    case "agent_message":
    case "agent_thought":
      return update.sessionUpdate;

    case "tool_call_update":
      if (update.status === "in_progress") return "tool_call";
      if (update.status === "completed" && update.content?.some((item) => item.type === "diff")) return "edit";
      return undefined;

    case "session_info_update":
    case "state_update":
      return undefined;
  }
}

function withoutImage(block: ContentBlock): Extract<ContentBlock, { type: "text" }> {
  return block.type === "image" ? { type: "text", text: OVERSIZED_IMAGE_NOTICE } : block;
}

function shrinkUpdate(update: RecordingUpdate, fits: (candidate: RecordingUpdate) => boolean): RecordingUpdate {
  switch (update.sessionUpdate) {
    case "state_update":
      return update;

    case "session_info_update":
      return fitText(fits, update.title, (title) => ({ sessionUpdate: "session_info_update", title }));

    case "user_message":
    case "agent_message":
    case "agent_thought": {
      const content = update.content.map(withoutImage);
      if (fits({ ...update, content })) return { ...update, content };

      const combined = content.map((block) => block.text).join("\n\n");
      return fitText(fits, combined, (text) => ({
        sessionUpdate: update.sessionUpdate,
        messageId: update.messageId,
        content: [{ type: "text", text }],
      }));
    }

    case "tool_call_update": {
      const stripped = { ...update, rawInput: undefined, rawOutput: undefined };
      if (fits(stripped)) return stripped;

      const content = stripped.content?.map((item): ToolCallContent =>
        item.type === "content"
          ? { type: "content", content: withoutImage(item.content) }
          : { type: "diff", changes: item.changes },
      );
      if (fits({ ...stripped, content })) return { ...stripped, content };

      const base: RecordingUpdate = {
        sessionUpdate: "tool_call_update",
        toolCallId: update.toolCallId,
        status: update.status,
        ...(update.name !== undefined ? { name: update.name } : {}),
        ...(update.kind !== undefined ? { kind: update.kind } : {}),
        ...(update.title !== undefined ? { title: truncateText(update.title, 4_096) } : {}),
      };
      const combined = (content ?? [])
        .flatMap((item) => (item.type === "content" && item.content.type === "text" ? [item.content.text] : []))
        .join("\n\n");
      if (combined.length === 0) return base;

      return fitText(fits, combined, (text) => ({
        ...base,
        content: [{ type: "content", content: { type: "text", text } }],
      }));
    }
  }
}

function fitText(
  fits: (candidate: RecordingUpdate) => boolean,
  text: string,
  build: (value: string) => RecordingUpdate,
): RecordingUpdate {
  let low = 0;
  let high = text.length;
  let best = build(truncateText(text, 0));

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = build(truncateText(text, mid));
    if (fits(candidate)) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return best;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  // Avoid splitting a UTF-16 surrogate pair.
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}${OVERSIZED_TRUNCATION_NOTICE}`;
}

function parseAppendOutput(
  output: ProcessOutput,
  thread: ThreadId,
  records: readonly AppendRecord[],
): AppendBatchResult {
  if (output.tag !== "exited") return { acknowledged: 0, error: processError(output) };

  let acknowledged = 0;
  const fencedTurns = new Set<number>();
  const resultFor = (error: CommandError | null): AppendBatchResult => ({
    acknowledged,
    fencedTurns: [...fencedTurns],
    error,
  });
  for (const line of output.stdout.split("\n")) {
    if (!line.trim()) continue;

    const parsed = tryParseJson(line);
    if (isRecord(parsed) && isRecord(parsed.error)) return resultFor(parseErrorEnvelope(parsed.error));

    const expected = records[acknowledged];
    if (!isRecord(parsed) || expected === undefined || !isAppendReceipt(parsed, thread, expected)) {
      return resultFor(missingReceipt(output));
    }
    if (parsed.disposition === "fenced" && expected.turnSequence !== undefined) {
      fencedTurns.add(expected.turnSequence);
    }
    acknowledged += 1;
  }

  const complete = output.exitCode === 0 && acknowledged === records.length;
  return resultFor(complete ? null : missingReceipt(output));
}

function isAppendReceipt(
  value: Record<string, unknown>,
  thread: ThreadId,
  { sequence, turnSequence }: AppendRecord,
): boolean {
  return (
    value.operation === "appended" &&
    value.thread_id === thread &&
    value.sequence === sequence &&
    isPositiveSafeInt(value.next_sequence) &&
    value.next_sequence > sequence &&
    (value.turn_sequence ?? null) === (turnSequence ?? null) &&
    (value.disposition === "recorded" || value.disposition === "duplicate" || value.disposition === "fenced")
  );
}

type ForkSnapshotEntry =
  | { tag: "item"; afterId: string | null; isForkOrigin: boolean; update: WatchUpdate | null }
  | { tag: "comment"; deliveredWith: string | null; update: WatchUpdate };

function inheritedSnapshotItems(snapshot: ReadonlyMap<string, ForkSnapshotEntry>): Set<string> {
  const inherited = new Set<string>();
  let current: string | null = null;
  for (const [key, entry] of snapshot) {
    if (entry.tag === "item" && entry.isForkOrigin) {
      current = key;
      break;
    }
  }
  while (current !== null && !inherited.has(current)) {
    inherited.add(current);
    const entry = snapshot.get(current);
    current = entry?.tag === "item" && entry.afterId !== null ? `item:${entry.afterId}` : null;
  }
  return inherited;
}

function parseErrorEnvelope(error: Record<string, unknown>): CommandError {
  const retryable = error.retryable === true;
  const message = typeof error.message === "string" ? error.message : "Delta CLI error";
  const code = typeof error.code === "string" ? error.code : null;
  return { code, retryable, reason: message };
}

function parseWatchUpdate(value: Record<string, unknown>): WatchUpdate | null {
  switch (value.type) {
    case "live":
      return { tag: "live" };

    case "presence":
      return Array.isArray(value.users) ? { tag: "presence", count: value.users.length } : null;

    case "turn":
      if (value.state === "idle") return { tag: "turn", turn: null };
      if (value.state === "running") return { tag: "turn", turn: { user: watchAuthor(value.user).name } };
      return null;

    case "ready":
    case "producer.turn": {
      // Reconnecting may be the first time Pi learns its turn was superseded.
      const { producer } = value;
      const turn = value.type === "ready" ? (isRecord(producer) ? producer.turn : null) : value;
      return isRecord(turn) && turn.status === "superseded" && isPositiveSafeInt(turn.sequence)
        ? { tag: "turn_superseded", sequence: turn.sequence }
        : null;
    }

    case "url":
      return value.url === null || isNonEmptyString(value.url) ? { tag: "url", url: value.url } : null;

    case "upload": {
      const { upload } = value;
      if (upload === null) return { tag: "upload", upload: null };
      if (!isRecord(upload)) return null;

      switch (upload.state) {
        case "queued":
        case "uploading":
        case "uploaded":
          return { tag: "upload", upload: { tag: upload.state } };
        case "failed":
          return {
            tag: "upload",
            upload: { tag: "failed", error: isRecord(upload.error) ? parseErrorEnvelope(upload.error) : null },
          };
        default:
          return null;
      }
    }

    case "publication": {
      const { publication } = value;
      if (
        isRecord(publication) &&
        (publication.state === "pending" || publication.state === "published") &&
        isNonEmptyString(publication.organization_id) &&
        (publication.visibility === "private" || publication.visibility === "organization")
      ) {
        return {
          tag: "publication",
          publication: { organizationId: publication.organization_id, visibility: publication.visibility },
        };
      }
      return { tag: "publication", publication: null };
    }

    case "worktrees": {
      if (!Array.isArray(value.worktrees)) return null;

      const worktrees: WorktreeRef[] = [];
      for (const item of value.worktrees as unknown[]) {
        if (!isRecord(item) || !isNonEmptyString(item.reference)) return null;
        worktrees.push(worktreeRef(item.reference));
      }
      return { tag: "worktrees", worktrees };
    }

    case "item": {
      const { item } = value;
      if (!isRecord(item) || item.open !== false || !isRecord(item.content)) return null;
      const { id, author, content } = item;
      if (!isNonEmptyString(id) || typeof content.routed_to === "string") return null;

      const turnId = isNonEmptyString(item.turn_id) ? item.turn_id : undefined;
      const text = transcriptText(content.text);
      if (item.kind === "user_message" || item.kind === "agent_message" || item.kind === "local_changes_forked") {
        if (text === "") return null;
        return {
          tag: "remote_message",
          message:
            item.kind === "local_changes_forked"
              ? { tag: "recovery_fork", id, text }
              : { tag: "message", id, turnId, text, author: watchAuthor(author), agent: item.kind === "agent_message" },
        };
      }

      if (item.kind === "tool_call" || item.kind === "shell") {
        const title = item.kind === "tool_call" ? transcriptText(content.title) || transcriptText(content.name) : "";
        return {
          tag: "remote_message",
          message: {
            tag: "tool_output",
            id,
            turnId,
            author: watchAuthor(author),
            kind: item.kind,
            title: truncateText(title, 240),
            status: truncateText(transcriptText(content.status), 40),
            ...toolOutput(content, text),
          },
        };
      }

      // Runtime and UI events on the Delta side don't belong in Pi's transcript or model context.
      let description: Pick<Extract<RemoteMessage, { tag: "transcript_item" }>, "kind" | "label">;
      switch (item.kind) {
        case "agent_thought":
          description = { kind: "thinking", label: "Thinking" };
          break;

        case "cross_agent_message":
        case "session_message": {
          const sender = transcriptText(item.kind === "cross_agent_message" ? content.sender : content.peer).trim();
          const direction = item.kind === "session_message" && content.direction === "sent" ? "to" : "from";
          description = {
            kind: "agent_note",
            label: sender ? `Message ${direction} "${sender}"` : `Message ${direction} another agent`,
          };
          break;
        }

        case "external_edits":
          description = { kind: "external_edits", label: "External edits" };
          break;

        case "land_result":
          return text
            ? {
                tag: "remote_message",
                message: {
                  tag: "land_result",
                  id,
                  author: watchAuthor(author),
                  text: truncateText(text, 12_000),
                  metadata: readLandMetadata(content.metadata),
                },
              }
            : null;

        default:
          return null;
      }

      if (!text) return null;
      const bounded = truncateText(text, 12_000);
      // An earlier worktree's diff can push a later view-only warning past the model input limit.
      const warning = "\n<not-recorded-view-only";
      const lastWarning = description.kind === "external_edits" && bounded !== text ? text.lastIndexOf(warning) : -1;
      const omittedViewOnlyChanges = lastWarning !== -1 && bounded.indexOf(">", lastWarning) === -1;
      return {
        tag: "remote_message",
        message: {
          tag: "transcript_item",
          id,
          author: watchAuthor(author),
          kind: description.kind,
          label: truncateText(description.label, 240),
          text: bounded,
          ...(omittedViewOnlyChanges ? { omittedViewOnlyChanges: true } : {}),
        },
      };
    }

    case "comment": {
      const { comment } = value;
      if (!isRecord(comment) || typeof comment.agent !== "boolean" || typeof comment.routed_to === "string")
        return null;

      const { id, author, text, target, chain, after_id: afterId } = comment;
      if (!isNonEmptyString(id) || typeof text !== "string" || !text.trim()) return null;

      const file = isRecord(target) && target.kind === "file" ? target : null;
      const transcript = isRecord(target) && target.kind === "transcript" ? target : null;
      const regions = Array.isArray(file?.regions) ? file.regions.filter(isRecord) : [];
      const quote = transcript?.quote ?? file?.selected ?? browserQuote(target) ?? videoQuote(target);
      const lines = regions.flatMap(({ first_line: first, last_line: last }) =>
        isPositiveSafeInt(first) && isPositiveSafeInt(last) && first <= last ? [{ first, last }] : [],
      );

      return {
        tag: "remote_message",
        message: {
          tag: "comment",
          id,
          deliveredWith: isNonEmptyString(comment.delivered_with) ? comment.delivered_with : undefined,
          author: watchAuthor(author),
          agent: comment.agent,
          chain: isNonEmptyString(chain) ? chain : null,
          afterId: isNonEmptyString(afterId) ? afterId : null,
          text,
          target: isNonEmptyString(file?.path)
            ? {
                kind: "file",
                worktree: isNonEmptyString(file.worktree) ? worktreeRef(file.worktree) : null,
                path: file.path,
                lines,
              }
            : transcript === null
              ? null
              : { kind: "transcript" },
          quote: isNonEmptyString(quote)
            ? quote
            : regions.flatMap(({ text }) => (isNonEmptyString(text) ? [text] : [])).join("\n") || null,
        },
      };
    }

    default:
      return null;
  }
}

function browserQuote(target: unknown): string | null {
  if (!isRecord(target) || target.kind !== "browser") return null;
  const lines: string[] = [];
  for (const [label, value] of [
    ["", target.source],
    ["Element: ", target.element_label],
    ["Selector: ", target.selector],
    ["Title: ", target.page_title],
    ["Tag: ", target.html_tag],
    ["Text: ", target.text_excerpt],
  ] as const) {
    if (typeof value !== "string") continue;
    const field = value
      .replace(/\s+/g, " ")
      .trim()
      .replace(/delta-img:\/\/\S*/g, "[Image]");
    if (field) {
      lines.push(label + field);
    }
  }
  const bounds = target.bounds;
  const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  if (isRecord(bounds)) {
    const { x, y, width, height } = bounds;
    if (finite(x) && finite(y) && finite(width) && finite(height)) {
      lines.push(`Bounds: ${x},${y} ${width}x${height}`);
    }
  }
  const viewport = target.viewport;
  if (isRecord(viewport) && finite(viewport.width) && finite(viewport.height)) {
    lines.push(`Viewport: ${viewport.width}x${viewport.height}`);
  }
  return lines.length ? truncateText(lines.join("\n"), 4096) : null;
}

function videoQuote(target: unknown): string | null {
  if (!isRecord(target) || target.kind !== "video") return null;
  // Delta's display source includes the timestamp and hides private inline media keys.
  const source = target.source;
  if (!isNonEmptyString(source)) return null;
  const rect = target.rect_basis_points;
  if (!isRecord(rect)) return source;

  const { x, y, width, height } = rect;
  if ((x !== 0 && !isPositiveSafeInt(x)) || (y !== 0 && !isPositiveSafeInt(y))) return source;
  if (!isPositiveSafeInt(width) || !isPositiveSafeInt(height) || x + width > 10000 || y + height > 10000) return source;

  const percent = (value: number) => `${(value / 100).toFixed(2)}%`;
  return `${source}\nFrame selection: left ${percent(x)}, top ${percent(y)}, width ${percent(width)}, height ${percent(height)}`;
}

function transcriptText(value: unknown): string {
  return typeof value === "string" && value.trim() ? value : "";
}

function toolOutput(fields: Record<string, unknown>, text: string) {
  const blocks: unknown[] = Array.isArray(fields.content) ? fields.content : [];
  const asText = (text: string): RemoteOutputBlock => ({ tag: "text", text });
  const parts = blocks.flatMap((block): RemoteOutputBlock[] => {
    if (!isRecord(block)) return [];
    switch (block.type) {
      case "content": {
        const content = block.content;
        if (!isRecord(content)) return [];
        if (content.type === "text") return [asText(transcriptText(content.text))];
        if (content.type === "image") return [asText("[Image]")];
        if (content.type === "audio") return [asText("[Audio]")];
        if (content.type === "resource_link") return [asText(transcriptText(content.uri) || "[Resource link]")];
        if (content.type === "resource") {
          const resource = content.resource;
          return [
            asText(
              isRecord(resource)
                ? transcriptText(resource.text) || transcriptText(resource.uri) || "[Resource]"
                : "[Resource]",
            ),
          ];
        }
        return [];
      }

      case "diff": {
        const patch = isRecord(block.patch) ? transcriptText(block.patch.text) : "";
        if (patch !== "") return [{ tag: "diff", text: patch }];
        const changes: unknown[] = Array.isArray(block.changes) ? block.changes : [];
        const paths = changes.flatMap((change) =>
          isRecord(change) && isNonEmptyString(change.path) ? [change.path] : [],
        );
        return [asText(paths.length > 0 ? `Changed files: ${paths.join(", ")}` : "[Diff]")];
      }

      case "terminal":
        return [asText("[Terminal session]")];

      default:
        return [];
    }
  });
  const output = parts.filter((part) => part.text);
  if (text && !output.some((part) => part.text === text)) {
    output.unshift(asText(text));
  }
  if (output.length === 0) {
    const raw = transcriptText(fields.rawOutput);
    if (raw) {
      output.push(asText(raw));
    }
  }

  let remaining = 12_000;
  const limited: RemoteOutputBlock[] = [];
  for (const [index, block] of output.entries()) {
    // The two newlines between blocks can consume the last of the budget.
    const next = remaining - block.text.length - 2;
    if (block.text.length > remaining || (next <= 0 && index + 1 < output.length)) {
      const text =
        block.text.length > remaining ? truncateText(block.text, remaining) : block.text + OVERSIZED_TRUNCATION_NOTICE;
      limited.push({ ...block, text });
      return { blocks: limited, truncated: true as const };
    }
    limited.push(block);
    remaining = next;
  }
  return { blocks: limited };
}

function watchAuthor(author: unknown) {
  const person = isRecord(author) ? author : null;
  return {
    name: isNonEmptyString(person?.name) ? person.name : null,
    userId: isNonEmptyString(person?.user_id) ? person.user_id : null,
  };
}

function mountExitError(output: ProcessOutput): CommandError {
  if (output.tag !== "exited") return processError(output);

  const parsed = tryParseJson(output.stdout.trim());
  if (isRecord(parsed) && isRecord(parsed.error)) return parseErrorEnvelope(parsed.error);

  return {
    code: "checkout_disconnected",
    retryable: true,
    reason: output.stderr.trim() || "Delta stopped syncing the repository.",
  };
}

function parseOutput<T>(
  output: ProcessOutput,
  receipt: (value: Record<string, unknown>) => Result<T, never> | null,
): Result<T, CommandError> {
  if (output.tag !== "exited") return { ok: false, error: processError(output) };

  const parsed = tryParseJson(output.stdout.trim());
  if (isRecord(parsed) && isRecord(parsed.error)) return { ok: false, error: parseErrorEnvelope(parsed.error) };

  if (output.exitCode === 0 && isRecord(parsed)) {
    const result = receipt(parsed);
    if (result !== null) return result;
  }

  return { ok: false, error: missingReceipt(output) };
}

function processError(output: Exclude<ProcessOutput, { tag: "exited" }>): CommandError {
  switch (output.tag) {
    case "not_found":
      return { code: "cli_not_found", retryable: false, reason: "Delta CLI not found on PATH" };

    case "aborted":
      return { code: "aborted", retryable: true, reason: "cancelled" };

    case "incompatible":
      return { code: "incompatible_cli", retryable: false, reason: output.reason };

    case "failed":
      return { code: null, retryable: true, reason: output.reason };
  }
}

function missingReceipt(output: Extract<ProcessOutput, { tag: "exited" }>): CommandError {
  const reason =
    output.stderr.trim() ||
    (output.exitCode === 0
      ? "invalid Delta CLI acknowledgment"
      : `delta exited with code ${output.exitCode ?? "unknown"}`);
  return { code: null, retryable: true, reason };
}

function tryParseJson(text: string): unknown {
  if (text.length === 0) return null;

  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isOrganization(value: unknown): value is Organization {
  return (
    isRecord(value) &&
    isNonEmptyString(value.id) &&
    typeof value.name === "string" &&
    typeof value.current === "boolean"
  );
}
