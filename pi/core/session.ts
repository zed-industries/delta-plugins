import { opId, producerId, threadId } from "./ids.ts";
import type { OpId, ProducerId, ThreadId } from "./ids.ts";

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export type Clock = {
  now(): number;
};

export type Visibility = "private" | "org";

export type CommandError = {
  retryable: boolean;
  reason: string;
};

type Cursor = { readonly entryId: string | null; readonly sequence: number };

type Recording =
  | { tag: "idle" }
  | { tag: "recording"; opId: OpId; attempt: number; dirty: boolean }
  | { tag: "backoff"; opId: OpId; attempt: number }
  | { tag: "blocked" };

export type ThreadState =
  | { tag: "creating"; opId: OpId; attempt: number }
  | { tag: "create_backoff"; opId: OpId; attempt: number; retryAt: number; reason: string }
  | { tag: "ready"; id: ThreadId; recording: Recording };

export type SessionState =
  | { tag: "unbound" }
  | {
      tag: "active";
      producerId: ProducerId;
      visibility: Visibility;
      thread: ThreadState;
      cursor: Cursor;
    }
  | {
      tag: "paused";
      producerId: ProducerId;
      visibility: Visibility;
      threadId: ThreadId | null;
      cursor: Cursor;
    };

export type SessionEvent =
  | { tag: "share"; producerId: ProducerId; visibility: Visibility }
  | { tag: "create_thread_result"; opId: OpId; result: Result<ThreadId, CommandError> }
  | { tag: "retry_create_thread"; opId: OpId }
  | { tag: "check_messages" }
  | { tag: "record_messages_result"; opId: OpId; cursor: Cursor; result: Result<void, CommandError> }
  | { tag: "retry_record_messages"; opId: OpId }
  | { tag: "pause" }
  | { tag: "resume" };

export type Effect =
  | { tag: "create_thread"; opId: OpId; producerId: ProducerId; visibility: Visibility }
  | { tag: "record_messages"; opId: OpId; threadId: ThreadId; producerId: ProducerId; cursor: Cursor }
  | { tag: "schedule_timer"; opId: OpId; at: number; event: SessionEvent }
  | { tag: "cancel"; opId: OpId };

export type Notice = { tag: "thread_create_failed" | "record_messages_failed"; reason: string };

export type StepResult = {
  effects: Effect[];
  notices: Notice[];
};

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
        session.#state = {
          tag: "paused",
          producerId: parsed.value.producerId,
          visibility: parsed.value.visibility,
          threadId: parsed.value.threadId,
          cursor: parsed.value.cursor,
        };
        break;

      case "active":
        session.#activate(
          parsed.value.producerId,
          parsed.value.visibility,
          threadIdOf(parsed.value.thread),
          parsed.value.cursor,
          effects,
        );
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
            this.#activate(event.producerId, event.visibility, null, { entryId: null, sequence: 1 }, effects);
            break;

          case "paused":
            this.#activate(this.#state.producerId, event.visibility, this.#state.threadId, this.#state.cursor, effects);
            break;

          case "active": {
            this.#state.visibility = event.visibility;

            const { thread } = this.#state;
            switch (thread.tag) {
              case "creating":
                break;

              case "create_backoff":
                effects.push({ tag: "cancel", opId: thread.opId });
                this.#retryCreateThread(1, effects);
                break;

              case "ready": {
                const { recording } = thread;
                switch (recording.tag) {
                  case "recording":
                    break;

                  case "backoff":
                    effects.push({ tag: "cancel", opId: recording.opId });
                    this.#startRecordingPass(1, effects);
                    break;

                  case "idle":
                  case "blocked":
                    this.#startRecordingPass(1, effects);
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

        if (event.result.ok) {
          this.#state.thread = { tag: "ready", id: event.result.value, recording: { tag: "idle" } };
          this.#startRecordingPass(1, effects);
        } else if (event.result.error.retryable) {
          const timerOpId = this.#allocOp();
          const attempt = this.#state.thread.attempt;
          const retryAt = this.#clock.now() + backoffDelayMs(attempt);

          this.#state.thread = {
            tag: "create_backoff",
            opId: timerOpId,
            attempt,
            retryAt,
            reason: event.result.error.reason,
          };

          effects.push({
            tag: "schedule_timer",
            opId: timerOpId,
            at: retryAt,
            event: { tag: "retry_create_thread", opId: timerOpId },
          });
        } else {
          this.#state = { tag: "unbound" };
          notices.push({ tag: "thread_create_failed", reason: event.result.error.reason });
        }
        break;
      }

      case "retry_create_thread": {
        if (this.#state.tag !== "active") break;
        if (this.#state.thread.tag !== "create_backoff" || this.#state.thread.opId !== event.opId) break;

        this.#retryCreateThread(this.#state.thread.attempt + 1, effects);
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

        if (this.#state.thread.tag === "creating" || this.#state.thread.tag === "create_backoff") {
          effects.push({ tag: "cancel", opId: this.#state.thread.opId });
        }

        if (this.#state.thread.tag === "ready") {
          const { recording } = this.#state.thread;
          if (recording.tag === "recording" || recording.tag === "backoff") {
            effects.push({ tag: "cancel", opId: recording.opId });
          }
        }

        this.#state = {
          tag: "paused",
          producerId: this.#state.producerId,
          visibility: this.#state.visibility,
          threadId: threadIdOf(this.#state.thread),
          cursor: this.#state.cursor,
        };
        break;
      }

      case "resume": {
        if (this.#state.tag !== "paused") break;

        this.#activate(
          this.#state.producerId,
          this.#state.visibility,
          this.#state.threadId,
          this.#state.cursor,
          effects,
        );
        break;
      }
    }

    return { effects, notices };
  }

  #activate(
    producerId: ProducerId,
    visibility: Visibility,
    threadId: ThreadId | null,
    cursor: Cursor,
    effects: Effect[],
  ): void {
    if (threadId !== null) {
      this.#state = {
        tag: "active",
        producerId,
        visibility,
        thread: { tag: "ready", id: threadId, recording: { tag: "idle" } },
        cursor,
      };

      this.#startRecordingPass(1, effects);
      return;
    }

    const id = this.#allocOp();

    this.#state = {
      tag: "active",
      producerId,
      visibility,
      thread: { tag: "creating", opId: id, attempt: 1 },
      cursor,
    };

    effects.push({ tag: "create_thread", opId: id, producerId, visibility });
  }

  #retryCreateThread(attempt: number, effects: Effect[]): void {
    if (this.#state.tag !== "active") return;

    const id = this.#allocOp();
    this.#state.thread = { tag: "creating", opId: id, attempt };

    effects.push({
      tag: "create_thread",
      opId: id,
      producerId: this.#state.producerId,
      visibility: this.#state.visibility,
    });
  }

  #startRecordingPass(attempt: number, effects: Effect[]): void {
    if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") return;

    const opId = this.#allocOp();
    this.#state.thread.recording = { tag: "recording", opId, attempt, dirty: false };
    effects.push({
      tag: "record_messages",
      opId,
      threadId: this.#state.thread.id,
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

function threadIdOf(thread: ThreadState): ThreadId | null {
  return thread.tag === "ready" ? thread.id : null;
}

function parseSessionState(value: unknown): Result<SessionState, string> {
  if (!isRecord(value)) return err("expected an object");
  if (typeof value.tag !== "string") return err("missing string tag");

  switch (value.tag) {
    case "unbound":
      return ok({ tag: "unbound" });

    case "paused": {
      if (!isNonEmptyString(value.producerId)) return err("invalid paused.producerId");
      if (!isVisibility(value.visibility)) return err("invalid paused.visibility");
      if (value.threadId !== null && !isNonEmptyString(value.threadId)) return err("invalid paused.threadId");

      const cursor = parseCursor(value.cursor);
      if (!cursor.ok) return cursor;

      return ok({
        tag: "paused",
        producerId: producerId(value.producerId),
        visibility: value.visibility,
        threadId: value.threadId === null ? null : threadId(value.threadId),
        cursor: cursor.value,
      });
    }

    case "active": {
      if (!isNonEmptyString(value.producerId)) return err("invalid active.producerId");
      if (!isVisibility(value.visibility)) return err("invalid active.visibility");

      const thread = parseThreadState(value.thread);
      if (!thread.ok) return err(`invalid active.thread: ${thread.error}`);

      const cursor = parseCursor(value.cursor);
      if (!cursor.ok) return cursor;

      return ok({
        tag: "active",
        producerId: producerId(value.producerId),
        visibility: value.visibility,
        thread: thread.value,
        cursor: cursor.value,
      });
    }

    default:
      return err(`unknown tag "${value.tag}"`);
  }
}

function parseThreadState(value: unknown): Result<ThreadState, string> {
  if (!isRecord(value)) return err("expected an object");
  if (typeof value.tag !== "string") return err("missing string tag");

  switch (value.tag) {
    case "creating": {
      if (!isPositiveSafeInt(value.opId)) return err("invalid creating.opId");
      if (!isPositiveSafeInt(value.attempt)) return err("invalid creating.attempt");

      return ok({ tag: "creating", opId: opId(value.opId), attempt: value.attempt });
    }

    case "create_backoff": {
      if (!isPositiveSafeInt(value.opId)) return err("invalid create_backoff.opId");
      if (!isPositiveSafeInt(value.attempt)) return err("invalid create_backoff.attempt");
      if (typeof value.retryAt !== "number" || !Number.isFinite(value.retryAt)) {
        return err("invalid create_backoff.retryAt");
      }
      if (typeof value.reason !== "string") return err("invalid create_backoff.reason");

      return ok({
        tag: "create_backoff",
        opId: opId(value.opId),
        attempt: value.attempt,
        retryAt: value.retryAt,
        reason: value.reason,
      });
    }

    case "ready": {
      if (!isNonEmptyString(value.id)) return err("invalid ready.id");

      return ok({ tag: "ready", id: threadId(value.id), recording: { tag: "idle" } });
    }

    default:
      return err(`unknown tag "${value.tag}"`);
  }
}

function parseCursor(value: unknown): Result<Cursor, string> {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isVisibility(value: unknown): value is Visibility {
  return value === "private" || value === "org";
}
