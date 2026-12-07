import { opId } from "./ids.ts";
import type { OpId, ProducerId, ThreadId } from "./ids.ts";

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export type Clock = {
  now(): number;
};

export type Visibility = "private" | "org";

export type CreateThreadError = {
  retryable: boolean;
  reason: string;
};

export type ThreadState =
  | { tag: "creating"; opId: OpId; attempt: number }
  | { tag: "create_backoff"; opId: OpId; attempt: number; retryAt: number; reason: string }
  | { tag: "ready"; id: ThreadId };

export type SessionState =
  | { tag: "unbound" }
  | {
      tag: "active";
      producerId: ProducerId;
      visibility: Visibility;
      thread: ThreadState;
    }
  | {
      tag: "paused";
      producerId: ProducerId;
      visibility: Visibility;
      threadId: ThreadId | null;
    };

export type SessionEvent =
  | { tag: "share"; producerId: ProducerId; visibility: Visibility }
  | { tag: "thread_create_result"; opId: OpId; result: Result<ThreadId, CreateThreadError> }
  | { tag: "retry_create_thread"; opId: OpId }
  | { tag: "pause" }
  | { tag: "resume" };

export type Effect =
  | { tag: "create_thread"; opId: OpId; producerId: ProducerId; visibility: Visibility }
  | { tag: "schedule_timer"; opId: OpId; at: number; event: SessionEvent }
  | { tag: "cancel"; opId: OpId };

export type Notice = { tag: "thread_create_failed"; reason: string };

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

  static restore(saved: SessionState, clock: Clock): { session: Session; effects: Effect[] } {
    const session = new Session(clock);
    const effects: Effect[] = [];

    switch (saved.tag) {
      case "unbound":
        break;

      case "paused":
        session.#state = {
          tag: "paused",
          producerId: saved.producerId,
          visibility: saved.visibility,
          threadId: saved.threadId,
        };
        break;

      case "active":
        session.#activate(saved.producerId, saved.visibility, threadIdOf(saved.thread), effects);
        break;
    }

    return { session, effects };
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
            this.#activate(event.producerId, event.visibility, null, effects);
            break;

          case "paused":
            this.#activate(this.#state.producerId, event.visibility, this.#state.threadId, effects);
            break;

          case "active":
            this.#state.visibility = event.visibility;
            if (this.#state.thread.tag === "create_backoff") {
              effects.push({ tag: "cancel", opId: this.#state.thread.opId });
              this.#retryCreateThread(1, effects);
            }
            break;
        }
        break;
      }

      case "thread_create_result": {
        if (this.#state.tag !== "active") break;
        if (this.#state.thread.tag !== "creating" || this.#state.thread.opId !== event.opId) break;

        if (event.result.ok) {
          this.#state.thread = { tag: "ready", id: event.result.value };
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

      case "pause": {
        if (this.#state.tag !== "active") break;

        if (this.#state.thread.tag === "creating" || this.#state.thread.tag === "create_backoff") {
          effects.push({ tag: "cancel", opId: this.#state.thread.opId });
        }

        this.#state = {
          tag: "paused",
          producerId: this.#state.producerId,
          visibility: this.#state.visibility,
          threadId: threadIdOf(this.#state.thread),
        };
        break;
      }

      case "resume": {
        if (this.#state.tag !== "paused") break;

        this.#activate(this.#state.producerId, this.#state.visibility, this.#state.threadId, effects);
        break;
      }
    }

    return { effects, notices };
  }

  #activate(producerId: ProducerId, visibility: Visibility, threadId: ThreadId | null, effects: Effect[]): void {
    if (threadId !== null) {
      this.#state = {
        tag: "active",
        producerId,
        visibility,
        thread: { tag: "ready", id: threadId },
      };
      return;
    }

    const id = this.#allocOp();

    this.#state = {
      tag: "active",
      producerId,
      visibility,
      thread: { tag: "creating", opId: id, attempt: 1 },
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
