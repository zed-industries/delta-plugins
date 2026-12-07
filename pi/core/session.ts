import { opId, producerId, threadId } from "./ids.ts";
import type { OpId, ProducerId, ThreadId } from "./ids.ts";
import { isNonEmptyString, isPositiveSafeInt, isRecord } from "./json.ts";

export type SessionState =
  | { tag: "unbound" }
  | {
      tag: "active";
      producerId: ProducerId;
      publication: Publication;
      thread: ThreadState;
      cursor: RecordingCursor;
    }
  | {
      tag: "paused";
      producerId: ProducerId;
      publication: Publication | null;
      binding: ThreadBinding;
      cursor: RecordingCursor;
      error: string | null;
    };

export type ThreadState =
  | { tag: "creating"; opId: OpId; attempt: number; binding: ThreadBinding }
  | { tag: "backoff"; opId: OpId; attempt: number; binding: ThreadBinding }
  | { tag: "ready"; threadId: ThreadId; recording: RecordingState };

type ThreadBinding = { tag: "pending"; threadId: ThreadId | null } | { tag: "accepted"; threadId: ThreadId };

type RecordingState =
  | { tag: "idle" }
  | { tag: "recording"; opId: OpId; attempt: number; dirty: boolean }
  | { tag: "backoff"; opId: OpId; attempt: number }
  | { tag: "blocked" };

type RecordingCursor = { readonly entryId: string | null; readonly sequence: number };

type RecordingSession = Pick<Extract<SessionState, { tag: "active" }>, "producerId" | "publication" | "cursor">;

export type Publication = { organizationId: string; visibility: Visibility };
export type Visibility = "private" | "organization";

export type SessionEvent =
  | { tag: "share"; producerId: ProducerId; publication: Publication }
  | { tag: "create_thread_result"; opId: OpId; result: Result<ThreadId, CommandError> }
  | { tag: "retry_create_thread"; opId: OpId }
  | { tag: "check_messages" }
  | { tag: "record_messages_result"; opId: OpId; cursor: RecordingCursor; result: Result<void, CommandError> }
  | { tag: "retry_record_messages"; opId: OpId }
  | { tag: "pause" }
  | { tag: "resume" };

export type Effect =
  | { tag: "create_thread"; opId: OpId; producerId: ProducerId; publication: Publication; binding: ThreadBinding }
  | { tag: "record_messages"; opId: OpId; threadId: ThreadId; producerId: ProducerId; cursor: RecordingCursor }
  | { tag: "schedule_timer"; opId: OpId; at: number; event: SessionEvent }
  | { tag: "cancel"; opId: OpId };

export type Notice = { tag: "thread_create_failed" | "record_messages_failed"; reason: string };

export type StepResult = {
  effects: Effect[];
  notices: Notice[];
};

export type Clock = {
  now(): number;
};

export type CommandError = {
  retryable: boolean;
  reason: string;
};

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export class Session {
  #state: SessionState;
  #clock: Clock;
  #nextOpId = 1;

  constructor(clock: Clock) {
    this.#state = { tag: "unbound" };
    this.#clock = clock;
  }

  static restore(saved: unknown, clock: Clock): Result<{ session: Session; effects: Effect[] }, string> {
    const parsed = parseSessionState(saved);
    if (!parsed.ok) return parsed;

    const session = new Session(clock);
    const effects: Effect[] = [];

    switch (parsed.value.tag) {
      case "unbound":
        break;

      case "paused":
        session.#state = parsed.value;
        break;

      case "active":
        session.#resume(parsed.value, bindingOf(parsed.value.thread), effects);
        break;
    }

    return { ok: true, value: { session, effects } };
  }

  get state(): Readonly<SessionState> {
    return this.#state;
  }

  step(event: SessionEvent): StepResult {
    const effects: Effect[] = [];
    const notices: Notice[] = [];

    switch (event.tag) {
      case "share": {
        switch (this.#state.tag) {
          case "unbound":
            this.#ensureThread(
              { producerId: event.producerId, publication: event.publication, cursor: { entryId: null, sequence: 1 } },
              { tag: "pending", threadId: null },
              effects,
            );
            break;

          case "paused": {
            const { producerId, publication, binding, cursor } = this.#state;
            this.#ensureThread({ producerId, publication: publication ?? event.publication, cursor }, binding, effects);
            break;
          }

          case "active": {
            const { thread } = this.#state;
            switch (thread.tag) {
              case "creating":
                break;

              case "backoff":
                effects.push({ tag: "cancel", opId: thread.opId });
                this.#ensureThread(this.#state, thread.binding, effects, thread.attempt);
                break;

              case "ready": {
                const { recording } = thread;
                switch (recording.tag) {
                  case "recording":
                    break;

                  case "backoff":
                    effects.push({ tag: "cancel", opId: recording.opId });
                    this.#ensureThread(this.#state, bindingOf(thread), effects);
                    break;

                  case "idle":
                  case "blocked":
                    this.#ensureThread(this.#state, bindingOf(thread), effects);
                    break;
                }
                break;
              }
            }
            break;
          }
        }
        break;
      }

      case "create_thread_result": {
        if (this.#state.tag !== "active") break;
        if (this.#state.thread.tag !== "creating" || this.#state.thread.opId !== event.opId) break;

        const { attempt, binding } = this.#state.thread;
        const result =
          event.result.ok && binding.threadId !== null && event.result.value !== binding.threadId
            ? err({ retryable: false, reason: "Delta returned a different thread; the existing binding was preserved" })
            : event.result;

        if (result.ok) {
          this.#state.thread = { tag: "ready", threadId: result.value, recording: { tag: "idle" } };
          this.#startRecordingPass(1, effects);
        } else if (result.error.retryable) {
          const timerOpId = this.#allocOp();
          const retryAt = this.#clock.now() + backoffDelayMs(attempt);

          this.#state.thread = {
            tag: "backoff",
            opId: timerOpId,
            attempt,
            binding,
          };

          effects.push({
            tag: "schedule_timer",
            opId: timerOpId,
            at: retryAt,
            event: { tag: "retry_create_thread", opId: timerOpId },
          });
        } else {
          this.#pause(this.#state, result.error.reason);
          notices.push({ tag: "thread_create_failed", reason: result.error.reason });
        }
        break;
      }

      case "retry_create_thread": {
        if (this.#state.tag !== "active") break;
        if (this.#state.thread.tag !== "backoff" || this.#state.thread.opId !== event.opId) break;

        this.#ensureThread(this.#state, this.#state.thread.binding, effects, this.#state.thread.attempt + 1);
        break;
      }

      case "check_messages": {
        if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") break;

        const { recording } = this.#state.thread;
        if (recording.tag === "idle") {
          this.#startRecordingPass(1, effects);
        } else if (recording.tag === "recording") {
          recording.dirty = true;
        }
        break;
      }

      case "record_messages_result": {
        if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") break;

        const recording = this.#state.thread.recording;
        if (recording.tag !== "recording" || recording.opId !== event.opId) break;

        this.#state.cursor = event.cursor;

        if (event.result.ok) {
          this.#state.thread.recording = { tag: "idle" };

          if (recording.dirty) {
            this.#startRecordingPass(1, effects);
          }
        } else if (event.result.error.retryable) {
          const opId = this.#allocOp();
          this.#state.thread.recording = { tag: "backoff", opId, attempt: recording.attempt };

          effects.push({
            tag: "schedule_timer",
            opId,
            at: this.#clock.now() + backoffDelayMs(recording.attempt),
            event: { tag: "retry_record_messages", opId },
          });
        } else {
          this.#state.thread.recording = { tag: "blocked" };
          notices.push({ tag: "record_messages_failed", reason: event.result.error.reason });
        }
        break;
      }

      case "retry_record_messages": {
        if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") break;

        const { recording } = this.#state.thread;
        if (recording.tag === "backoff" && recording.opId === event.opId) {
          this.#startRecordingPass(recording.attempt + 1, effects);
        }
        break;
      }

      case "pause": {
        if (this.#state.tag !== "active") break;

        if (this.#state.thread.tag === "creating" || this.#state.thread.tag === "backoff") {
          effects.push({ tag: "cancel", opId: this.#state.thread.opId });
        }

        if (this.#state.thread.tag === "ready") {
          const { recording } = this.#state.thread;
          if (recording.tag === "recording" || recording.tag === "backoff") {
            effects.push({ tag: "cancel", opId: recording.opId });
          }
        }

        this.#pause(this.#state, null);
        break;
      }

      case "resume": {
        if (this.#state.tag !== "paused" || this.#state.publication === null) break;

        const { producerId, publication, binding, cursor } = this.#state;
        this.#resume({ producerId, publication, cursor }, binding, effects);
        break;
      }
    }

    return { effects, notices };
  }

  #resume(session: RecordingSession, binding: ThreadBinding, effects: Effect[]): void {
    if (binding.tag === "pending") {
      this.#ensureThread(session, binding, effects);
      return;
    }

    const { producerId, publication, cursor } = session;
    this.#state = {
      tag: "active",
      producerId,
      publication,
      thread: { tag: "ready", threadId: binding.threadId, recording: { tag: "idle" } },
      cursor,
    };

    this.#startRecordingPass(1, effects);
  }

  #pause(state: Extract<SessionState, { tag: "active" }>, error: string | null): void {
    const binding = bindingOf(state.thread);
    this.#state = {
      tag: "paused",
      producerId: state.producerId,
      publication: error !== null && binding.tag === "pending" ? null : state.publication,
      binding,
      cursor: state.cursor,
      error,
    };
  }

  #ensureThread(
    { producerId, publication, cursor }: RecordingSession,
    binding: ThreadBinding,
    effects: Effect[],
    attempt = 1,
  ): void {
    const opId = this.#allocOp();
    this.#state = {
      tag: "active",
      producerId,
      publication,
      thread: { tag: "creating", opId, attempt, binding },
      cursor,
    };

    effects.push({ tag: "create_thread", opId, producerId, publication, binding });
  }

  #startRecordingPass(attempt: number, effects: Effect[]): void {
    if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") return;

    const opId = this.#allocOp();
    this.#state.thread.recording = { tag: "recording", opId, attempt, dirty: false };
    effects.push({
      tag: "record_messages",
      opId,
      threadId: this.#state.thread.threadId,
      producerId: this.#state.producerId,
      cursor: this.#state.cursor,
    });
  }

  #allocOp(): OpId {
    return opId(this.#nextOpId++);
  }
}

const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

function backoffDelayMs(attempt: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_MS);
}

function bindingOf(thread: ThreadState): ThreadBinding {
  return thread.tag === "ready" ? { tag: "accepted", threadId: thread.threadId } : thread.binding;
}

function parseSessionState(value: unknown): Result<SessionState, string> {
  if (!isRecord(value)) return err("expected an object");
  if (typeof value.tag !== "string") return err("missing string tag");
  if (value.tag === "unbound") return ok({ tag: "unbound" });
  if (value.tag !== "paused" && value.tag !== "active") return err(`unknown tag "${value.tag}"`);
  if (!isNonEmptyString(value.producerId)) return err("invalid producerId");

  const cursor = parseCursor(value.cursor);
  if (!cursor.ok) return cursor;

  // Old local bindings never approved an organization. Preserve them without uploading on restore.
  let publication: Publication | null = null;
  if (value.publication !== undefined && value.publication !== null) {
    const { publication: target } = value;
    if (!isRecord(target) || !isNonEmptyString(target.organizationId) || !isVisibility(target.visibility)) {
      return err("invalid publication");
    }

    publication = { organizationId: target.organizationId, visibility: target.visibility };
  }

  const producer = producerId(value.producerId);
  if (value.tag === "paused") {
    const binding = parseBinding(value.binding, value.threadId);
    if (!binding.ok) return binding;
    if (binding.value.tag === "accepted" && publication === null) return err("missing accepted publication");
    const error = value.error ?? null;
    if (error !== null && typeof error !== "string") return err("invalid paused.error");

    return ok({
      tag: "paused",
      producerId: producer,
      publication,
      binding: binding.value,
      cursor: cursor.value,
      error,
    });
  }

  const thread = parseThreadState(value.thread);
  if (!thread.ok) return err(`invalid active.thread: ${thread.error}`);

  if (publication === null) {
    return ok({
      tag: "paused",
      producerId: producer,
      publication,
      binding: { tag: "pending", threadId: bindingOf(thread.value).threadId },
      cursor: cursor.value,
      error: null,
    });
  }

  return ok({ tag: "active", producerId: producer, publication, thread: thread.value, cursor: cursor.value });
}

function parseThreadState(value: unknown): Result<ThreadState, string> {
  if (!isRecord(value)) return err("expected an object");
  if (typeof value.tag !== "string") return err("missing string tag");

  switch (value.tag) {
    case "creating":
    case "create_backoff":
    case "backoff": {
      if (!isPositiveSafeInt(value.opId)) return err(`invalid ${value.tag}.opId`);
      if (!isPositiveSafeInt(value.attempt)) return err(`invalid ${value.tag}.attempt`);
      const binding = parseBinding(value.binding, value.existingId ?? null);
      if (!binding.ok) return binding;

      return ok({
        tag: value.tag === "creating" ? "creating" : "backoff",
        opId: opId(value.opId),
        attempt: value.attempt,
        binding: binding.value,
      });
    }

    case "ready": {
      const id = value.threadId ?? value.id;
      if (!isNonEmptyString(id)) return err("invalid ready.threadId");

      return ok({ tag: "ready", threadId: threadId(id), recording: { tag: "idle" } });
    }

    default:
      return err(`unknown tag "${value.tag}"`);
  }
}

function parseBinding(value: unknown, oldThreadId: unknown): Result<ThreadBinding, string> {
  const binding = value === undefined ? { tag: "pending", threadId: oldThreadId } : value;
  if (!isRecord(binding)) return err("invalid thread binding");

  if (binding.tag === "accepted" && isNonEmptyString(binding.threadId)) {
    return ok({ tag: "accepted", threadId: threadId(binding.threadId) });
  }

  if (binding.tag === "pending" && (binding.threadId === null || isNonEmptyString(binding.threadId))) {
    return ok({ tag: "pending", threadId: binding.threadId === null ? null : threadId(binding.threadId) });
  }

  return err("invalid thread binding");
}

function parseCursor(value: unknown): Result<RecordingCursor, string> {
  // Existing session files predate recording.
  if (value === undefined) return ok({ entryId: null, sequence: 1 });
  if (!isRecord(value) || !isPositiveSafeInt(value.sequence)) return err("invalid cursor.sequence");
  if (value.sequence === 1 && value.entryId === null) return ok({ entryId: null, sequence: 1 });
  if (value.sequence <= 1 || !isNonEmptyString(value.entryId)) return err("invalid cursor.entryId");

  return ok({ entryId: value.entryId, sequence: value.sequence });
}

function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

function isVisibility(value: unknown): value is Visibility {
  return value === "private" || value === "organization";
}
