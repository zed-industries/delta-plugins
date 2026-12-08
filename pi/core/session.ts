import { opId, producerId, threadId, worktreeRef } from "./ids.ts";
import type { OpId, ProducerId, ThreadId, WorktreeRef } from "./ids.ts";
import { isNonEmptyString, isPositiveSafeInt, isRecord } from "./json.ts";

// TODO: Add exclusive session ownership state so concurrent processes on the same session don't race on recording, mounts, or watches.
export type SessionState =
  | { tag: "unbound" }
  | {
      tag: "active";
      producerId: ProducerId;
      publication: Publication;
      thread: ThreadState;
      cursor: RecordingCursor;
      checkouts: Record<string, CheckoutState>;
    }
  | {
      tag: "paused";
      producerId: ProducerId;
      publication: Publication | null;
      binding: ThreadBinding;
      cursor: RecordingCursor;
      error: Failure | null;
      checkouts: Record<string, CheckoutBinding>;
    };

// TODO: Observe subagents and thread metadata on the watch.
export type ThreadState =
  | { tag: "creating"; opId: OpId; attempt: number; binding: ThreadBinding; lastError: Failure | null }
  | { tag: "backoff"; opId: OpId; attempt: number; binding: ThreadBinding; error: Failure }
  | {
      tag: "ready";
      threadId: ThreadId;
      recording: RecordingState;
      url: string | null;
      watch: WatchState;
      upload: UploadState;
    };

type ThreadBinding =
  { tag: "pending"; threadId: ThreadId | null } | { tag: "accepted"; threadId: ThreadId; url: string | null };

type UploadState = { tag: "queued" | "uploading" | "uploaded" } | { tag: "failed"; error: Failure | null } | null;

export type WatchUpdate =
  | { tag: "live" }
  | { tag: "presence"; count: number }
  | { tag: "turn"; running: boolean }
  | { tag: "url"; url: string | null }
  | { tag: "upload"; upload: UploadState }
  | { tag: "publication"; publication: WatchedPublication | null }
  | { tag: "worktrees"; worktrees: readonly WorktreeRef[] }
  | { tag: "remote_message"; message: RemoteMessage };

export type RemoteMessage = {
  id: string;
  author: { name: string | null; userId: string | null };
  agent: boolean;
  text: string;
} & ({ tag: "message" } | { tag: "comment"; path: string | null; quote: string | null });

type WatchState =
  | { tag: "unavailable" }
  | { tag: "connecting" | "backoff"; opId: OpId; attempt: number }
  | {
      tag: "live";
      opId: OpId;
      count: number;
      running: boolean;
      publication: WatchedPublication | null;
      worktrees: readonly WorktreeRef[] | null;
    };

type CheckoutBinding = { reference: WorktreeRef | null };
type CheckoutTarget = CheckoutBinding & { directory: string };
export type PreparedCheckout = CheckoutTarget & { reference: WorktreeRef };

type CheckoutState = CheckoutBinding &
  (
    | { tag: "idle" | "blocked" }
    | { tag: "waiting"; attempt: number }
    | { tag: "opening" | "backoff"; opId: OpId; attempt: number }
    | { tag: "mounted"; opId: OpId; reference: WorktreeRef }
  );

// TODO: Track live turn_start/turn_end signals and abort the local turn when Delta returns a fenced receipt.
type RecordingState =
  | { tag: "idle" }
  | { tag: "recording"; opId: OpId; attempt: number; dirty: boolean; lastError: Failure | null }
  | { tag: "backoff"; opId: OpId; attempt: number; error: Failure }
  | { tag: "blocked"; error: Failure };

export type RecordingCursor = { readonly entryId: string | null; readonly sequence: number };

type RecordingSession = Pick<Extract<SessionState, { tag: "active" }>, "producerId" | "publication" | "cursor"> & {
  checkouts: Readonly<Record<string, CheckoutBinding>>;
};

export type Publication = { organizationId: string; organizationName: string | null; visibility: Visibility };
export type Visibility = "private" | "organization";
type WatchedPublication = Pick<Publication, "organizationId" | "visibility">;

type SharePlan = { tag: "new" } | { tag: "existing"; publication: Publication | null };
type ShareRefusal = { tag: "share_destination_set" | "already_syncing" };
type LinkUnavailable = { tag: "session_unshared" | "link_no_destination" | "link_pending" };

export type SessionEvent =
  | {
      tag: "share";
      producerId: ProducerId;
      publication: Publication;
      checkoutDirectories?: readonly string[];
      explicitDestination?: boolean;
    }
  | { tag: "create_thread_result"; opId: OpId; result: Result<ThreadId, CommandError> }
  | { tag: "retry_create_thread"; opId: OpId }
  | { tag: "check_messages" }
  | { tag: "record_messages_result"; opId: OpId; cursor: RecordingCursor; result: Result<void, CommandError> }
  | { tag: "retry_record_messages"; opId: OpId }
  | { tag: "thread_watch_update"; opId: OpId; update: WatchUpdate }
  | { tag: "thread_watch_ended"; opId: OpId; error: CommandError }
  | { tag: "retry_thread_watch"; opId: OpId }
  | { tag: "attach_checkout"; directory: string }
  | { tag: "connect_checkout_result"; directory: string; opId: OpId; result: Result<WorktreeRef, CommandError> }
  | { tag: "checkout_mount_ended"; directory: string; opId: OpId; error: CommandError }
  | { tag: "retry_connect_checkout"; directory: string; opId: OpId }
  | { tag: "pause" }
  | { tag: "resume" };

export type Effect =
  | { tag: "create_thread"; opId: OpId; producerId: ProducerId; publication: Publication; binding: ThreadBinding }
  | { tag: "record_messages"; opId: OpId; threadId: ThreadId; producerId: ProducerId; cursor: RecordingCursor }
  | { tag: "watch_thread"; opId: OpId; threadId: ThreadId; producerId: ProducerId }
  | { tag: "deliver_remote_message"; message: RemoteMessage }
  | {
      tag: "connect_checkout";
      opId: OpId;
      threadId: ThreadId;
      publication: Publication;
      worktrees: readonly WorktreeRef[];
      checkout: CheckoutTarget;
    }
  | { tag: "schedule_timer"; opId: OpId; at: number; event: SessionEvent }
  | { tag: "cancel"; opId: OpId };

export type Notice =
  | { tag: "thread_create_failed"; error: Failure; retry: "share" | "resume" }
  | { tag: "record_messages_failed"; error: Failure }
  | { tag: "checkout_failed"; directory: string; error: Failure }
  | ShareRefusal
  | LinkUnavailable
  | { tag: "resume_no_destination" | "pause_unshared" | "sync_paused" }
  | { tag: "already_paused"; retry: "share" | "resume" }
  | {
      tag:
        | "attach_unshared"
        | "attach_paused"
        | "attach_connecting"
        | "checkout_already_mounted"
        | "checkout_already_opening";
    }
  | { tag: "thread_url_ready"; url: string };

export type StepResult = {
  effects: Effect[];
  notices: Notice[];
};

export type Clock = {
  now(): number;
};

export type Failure = {
  code: string | null;
  reason: string;
};

export type CommandError = Failure & {
  retryable: boolean;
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

  get isSyncing(): boolean {
    if (this.#state.tag !== "active") return false;
    if (this.#state.thread.tag === "creating") return this.#state.thread.lastError === null;
    if (this.#state.thread.tag !== "ready") return false;

    const { recording } = this.#state.thread;
    return recording.tag === "idle" || (recording.tag === "recording" && recording.lastError === null);
  }

  get url(): string | null {
    return threadUrlOf(this.#state);
  }

  planShare(explicitDestination: boolean): Result<SharePlan, ShareRefusal> {
    const state = this.#state;
    if (state.tag === "unbound") return ok({ tag: "new" });
    if (explicitDestination && state.publication !== null) return err({ tag: "share_destination_set" });
    if (this.isSyncing) return err({ tag: "already_syncing" });
    return ok({ tag: "existing", publication: state.publication });
  }

  threadLink(): Result<string, LinkUnavailable> {
    const state = this.#state;
    if (state.tag === "unbound") return err({ tag: "session_unshared" });
    if (state.tag === "paused" && state.publication === null) return err({ tag: "link_no_destination" });
    const url = this.url;
    return url === null ? err({ tag: "link_pending" }) : ok(url);
  }

  // TODO: Support forked sessions via delta thread create --parent --fork-after (for Pi /fork and /tree branches).
  step(event: SessionEvent): StepResult {
    const effects: Effect[] = [];
    const notices: Notice[] = [];

    switch (event.tag) {
      case "share": {
        const plan = this.planShare(event.explicitDestination === true);
        if (!plan.ok) {
          notices.push(plan.error);
          break;
        }

        switch (this.#state.tag) {
          case "unbound":
            this.#ensureThread(
              {
                producerId: event.producerId,
                publication: event.publication,
                cursor: { entryId: null, sequence: 1 },
                checkouts: Object.fromEntries(
                  (event.checkoutDirectories ?? []).map((directory) => [directory, { reference: null }]),
                ),
              },
              { tag: "pending", threadId: null },
              effects,
            );
            break;

          case "paused": {
            const { producerId, publication, binding, cursor, checkouts } = this.#state;
            this.#ensureThread(
              { producerId, publication: publication ?? event.publication, cursor, checkouts },
              binding,
              effects,
            );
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
                  case "idle":
                    break;

                  case "backoff":
                  case "blocked":
                    if (recording.tag === "backoff") {
                      effects.push({ tag: "cancel", opId: recording.opId });
                    }
                    cancelWatch(thread.watch, effects);
                    cancelCheckouts(this.#state.checkouts, effects);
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
            ? err({
                code: "thread_mismatch",
                retryable: false,
                reason: "Delta returned a different thread; the existing binding was preserved",
              })
            : event.result;

        if (result.ok) {
          const url = binding.tag === "accepted" ? binding.url : null;
          this.#enterReady(this.#state, result.value, url, effects);
        } else if (result.error.retryable) {
          const timerOpId = this.#allocOp();
          const retryAt = this.#clock.now() + backoffDelayMs(attempt);

          this.#state.thread = {
            tag: "backoff",
            opId: timerOpId,
            attempt,
            binding,
            error: toFailure(result.error),
          };

          effects.push({
            tag: "schedule_timer",
            opId: timerOpId,
            at: retryAt,
            event: { tag: "retry_create_thread", opId: timerOpId },
          });
        } else {
          const error = toFailure(result.error);
          this.#pause(this.#state, error);
          notices.push({ tag: "thread_create_failed", error, retry: binding.tag === "pending" ? "share" : "resume" });
        }
        break;
      }

      case "retry_create_thread": {
        if (this.#state.tag !== "active") break;
        if (this.#state.thread.tag !== "backoff" || this.#state.thread.opId !== event.opId) break;

        this.#ensureThread(
          this.#state,
          this.#state.thread.binding,
          effects,
          this.#state.thread.attempt + 1,
          this.#state.thread.error,
        );
        break;
      }

      case "check_messages": {
        if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") break;

        const { recording } = this.#state.thread;
        if (recording.tag === "idle") {
          this.#startRecordingPass(1, null, effects);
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
            this.#startRecordingPass(1, null, effects);
          }
        } else if (event.result.error.retryable) {
          const opId = this.#allocOp();
          this.#state.thread.recording = {
            tag: "backoff",
            opId,
            attempt: recording.attempt,
            error: toFailure(event.result.error),
          };

          effects.push({
            tag: "schedule_timer",
            opId,
            at: this.#clock.now() + backoffDelayMs(recording.attempt),
            event: { tag: "retry_record_messages", opId },
          });
        } else {
          const error = toFailure(event.result.error);
          this.#state.thread.recording = { tag: "blocked", error };
          notices.push({ tag: "record_messages_failed", error });
        }
        break;
      }

      case "retry_record_messages": {
        if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") break;

        const { recording } = this.#state.thread;
        if (recording.tag === "backoff" && recording.opId === event.opId) {
          this.#startRecordingPass(recording.attempt + 1, recording.error, effects);
        }
        break;
      }

      case "thread_watch_update": {
        if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") break;

        const { thread } = this.#state;
        const { watch } = thread;
        if ((watch.tag !== "connecting" && watch.tag !== "live") || watch.opId !== event.opId) break;

        const { update } = event;
        switch (update.tag) {
          case "live":
            if (watch.tag === "connecting") {
              thread.watch = {
                tag: "live",
                opId: watch.opId,
                count: 0,
                running: false,
                publication: null,
                worktrees: null,
              };
            }
            break;

          case "presence":
            if (watch.tag === "live") {
              watch.count = update.count;
            }
            break;

          case "turn":
            if (watch.tag === "live") {
              watch.running = update.running;
            }
            break;

          case "url":
            if (thread.url !== update.url) {
              thread.url = update.url;
              if (update.url !== null) {
                notices.push({ tag: "thread_url_ready", url: update.url });
              }
            }
            break;

          case "upload":
            thread.upload = update.upload;
            break;

          case "publication":
            if (watch.tag === "live") {
              watch.publication = update.publication;
              if (!matchesPublication(watch.publication, this.#state.publication)) {
                this.#deferOpeningCheckouts(effects);
              }
              this.#connectWaitingCheckouts(effects, notices);
            }
            break;

          case "worktrees":
            if (watch.tag === "live") {
              watch.worktrees = update.worktrees;
              this.#connectWaitingCheckouts(effects, notices);
            }
            break;

          case "remote_message":
            effects.push({ tag: "deliver_remote_message", message: update.message });
            break;
        }
        break;
      }

      case "thread_watch_ended": {
        if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") break;

        const { thread } = this.#state;
        const { watch } = thread;
        if ((watch.tag !== "connecting" && watch.tag !== "live") || watch.opId !== event.opId) break;

        this.#deferOpeningCheckouts(effects);
        thread.upload = null;
        if (!event.error.retryable) {
          thread.watch = { tag: "unavailable" };
          break;
        }

        const attempt = watch.tag === "connecting" ? watch.attempt : 1;
        const opId = this.#allocOp();
        thread.watch = { tag: "backoff", opId, attempt };
        effects.push({
          tag: "schedule_timer",
          opId,
          at: this.#clock.now() + backoffDelayMs(attempt),
          event: { tag: "retry_thread_watch", opId },
        });
        break;
      }

      case "retry_thread_watch": {
        if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") break;

        const { watch } = this.#state.thread;
        if (watch.tag === "backoff" && watch.opId === event.opId) {
          this.#startWatch(watch.attempt + 1, effects);
        }
        break;
      }

      case "attach_checkout": {
        const state = this.#state;
        if (state.tag === "unbound") {
          notices.push({ tag: "attach_unshared" });
          break;
        }
        if (state.tag === "paused") {
          notices.push({ tag: "attach_paused" });
          break;
        }
        if (state.thread.tag !== "ready") {
          notices.push({ tag: "attach_connecting" });
          break;
        }

        const { directory } = event;
        const checkout = state.checkouts[directory];
        if (checkout?.tag === "opening" || checkout?.tag === "waiting" || checkout?.tag === "mounted") {
          notices.push({ tag: checkout.tag === "mounted" ? "checkout_already_mounted" : "checkout_already_opening" });
          break;
        }

        if (checkout?.tag === "backoff") {
          effects.push({ tag: "cancel", opId: checkout.opId });
        }
        this.#startCheckoutConnection({ directory, reference: checkout?.reference ?? null }, 1, effects, notices);
        break;
      }

      case "connect_checkout_result": {
        if (this.#state.tag !== "active") break;

        const { directory, opId } = event;
        const checkout = this.#state.checkouts[directory];
        if (checkout?.tag !== "opening" || checkout.opId !== opId) break;

        if (!event.result.ok) {
          this.#checkoutFailed(
            { directory, reference: checkout.reference },
            checkout.attempt,
            event.result.error,
            effects,
            notices,
          );
        } else if (checkout.reference === null) {
          // Record the prepared reference before letting the mount bind it to a directory.
          this.#startCheckoutConnection(
            { directory, reference: event.result.value },
            checkout.attempt,
            effects,
            notices,
          );
        } else {
          this.#state.checkouts[directory] = { tag: "mounted", reference: event.result.value, opId };
        }
        break;
      }

      case "checkout_mount_ended": {
        if (this.#state.tag !== "active") break;

        const { directory, opId } = event;
        const checkout = this.#state.checkouts[directory];
        if (checkout?.tag === "mounted" && checkout.opId === opId) {
          this.#checkoutFailed({ directory, reference: checkout.reference }, 1, event.error, effects, notices);
        }
        break;
      }

      case "retry_connect_checkout": {
        if (this.#state.tag !== "active") break;

        const { directory, opId } = event;
        const checkout = this.#state.checkouts[directory];
        if (checkout?.tag === "backoff" && checkout.opId === opId) {
          this.#startCheckoutConnection(
            { directory, reference: checkout.reference },
            checkout.attempt + 1,
            effects,
            notices,
          );
        }
        break;
      }

      case "pause": {
        if (this.#state.tag === "unbound") {
          notices.push({ tag: "pause_unshared" });
          break;
        }
        if (this.#state.tag === "paused") {
          notices.push({ tag: "already_paused", retry: this.#state.publication === null ? "share" : "resume" });
          break;
        }

        if (this.#state.thread.tag === "creating" || this.#state.thread.tag === "backoff") {
          effects.push({ tag: "cancel", opId: this.#state.thread.opId });
        }

        if (this.#state.thread.tag === "ready") {
          const { recording } = this.#state.thread;
          if (recording.tag === "recording" || recording.tag === "backoff") {
            effects.push({ tag: "cancel", opId: recording.opId });
          }
          cancelWatch(this.#state.thread.watch, effects);
        }

        cancelCheckouts(this.#state.checkouts, effects);
        this.#pause(this.#state, null);
        notices.push({ tag: "sync_paused" });
        break;
      }

      case "resume": {
        switch (this.#state.tag) {
          case "unbound":
            notices.push({ tag: "session_unshared" });
            break;

          case "paused": {
            if (this.#state.publication === null) {
              notices.push({ tag: "resume_no_destination" });
              break;
            }

            const { producerId, publication, binding, cursor, checkouts } = this.#state;
            this.#resume({ producerId, publication, cursor, checkouts }, binding, effects);
            break;
          }

          case "active": {
            const { thread } = this.#state;
            if (thread.tag === "backoff") {
              effects.push({ tag: "cancel", opId: thread.opId });
              this.#ensureThread(this.#state, thread.binding, effects);
            } else if (thread.tag === "ready") {
              if (thread.recording.tag === "backoff") {
                effects.push({ tag: "cancel", opId: thread.recording.opId });
                this.#startRecordingPass(1, null, effects);
              } else if (thread.recording.tag === "blocked") {
                this.#startRecordingPass(1, null, effects);
              }

              if (thread.watch.tag === "backoff" || thread.watch.tag === "unavailable") {
                cancelWatch(thread.watch, effects);
                this.#startWatch(1, effects);
              }
            }
            if (effects.length === 0 && this.isSyncing) {
              notices.push({ tag: "already_syncing" });
            }
            break;
          }
        }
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

    this.#enterReady(session, binding.threadId, binding.url, effects);
  }

  #enterReady(session: RecordingSession, id: ThreadId, url: string | null, effects: Effect[]): void {
    const { producerId, publication, cursor, checkouts } = session;
    this.#state = {
      tag: "active",
      producerId,
      publication,
      thread: {
        tag: "ready",
        threadId: id,
        recording: { tag: "idle" },
        url,
        watch: { tag: "unavailable" },
        upload: null,
      },
      cursor,
      checkouts: Object.fromEntries(
        Object.entries(checkouts).map(([directory, { reference }]) => [
          directory,
          { tag: "waiting", reference, attempt: 1 },
        ]),
      ),
    };

    this.#startRecordingPass(1, null, effects);
    this.#startWatch(1, effects);
  }

  #pause(state: Extract<SessionState, { tag: "active" }>, error: Failure | null): void {
    const binding = bindingOf(state.thread);
    this.#state = {
      tag: "paused",
      producerId: state.producerId,
      publication: error !== null && binding.tag === "pending" ? null : state.publication,
      binding,
      cursor: state.cursor,
      error,
      checkouts: Object.fromEntries(
        Object.entries(state.checkouts).map(([directory, { reference }]) => [directory, { reference }]),
      ),
    };
  }

  #ensureThread(
    { producerId, publication, cursor, checkouts }: RecordingSession,
    binding: ThreadBinding,
    effects: Effect[],
    attempt = 1,
    lastError: Failure | null = null,
  ): void {
    const opId = this.#allocOp();
    this.#state = {
      tag: "active",
      producerId,
      publication,
      thread: { tag: "creating", opId, attempt, binding, lastError },
      cursor,
      checkouts: idleCheckouts(checkouts),
    };

    effects.push({ tag: "create_thread", opId, producerId, publication, binding });
  }

  #startRecordingPass(attempt: number, lastError: Failure | null, effects: Effect[]): void {
    if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") return;

    const opId = this.#allocOp();
    this.#state.thread.recording = { tag: "recording", opId, attempt, dirty: false, lastError };
    effects.push({
      tag: "record_messages",
      opId,
      threadId: this.#state.thread.threadId,
      producerId: this.#state.producerId,
      cursor: this.#state.cursor,
    });
  }

  #connectWaitingCheckouts(effects: Effect[], notices: Notice[]): void {
    if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") return;
    const { watch } = this.#state.thread;
    if (watch.tag !== "live" || watch.publication === null || watch.worktrees === null) return;

    for (const [directory, checkout] of Object.entries(this.#state.checkouts)) {
      if (checkout.tag === "waiting") {
        this.#startCheckoutConnection({ directory, reference: checkout.reference }, checkout.attempt, effects, notices);
      }
    }
  }

  #deferOpeningCheckouts(effects: Effect[]): void {
    if (this.#state.tag !== "active") return;

    for (const [directory, checkout] of Object.entries(this.#state.checkouts)) {
      if (checkout.tag === "opening") {
        this.#state.checkouts[directory] = { tag: "waiting", reference: checkout.reference, attempt: checkout.attempt };
        effects.push({ tag: "cancel", opId: checkout.opId });
      }
    }
  }

  #startCheckoutConnection(
    { directory, reference }: CheckoutTarget,
    attempt: number,
    effects: Effect[],
    notices: Notice[],
  ): void {
    if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") return;

    const {
      publication,
      thread: { threadId, watch },
    } = this.#state;
    if (watch.tag !== "live" || watch.publication === null || watch.worktrees === null) {
      this.#state.checkouts[directory] = { tag: "waiting", reference, attempt };
      return;
    }

    if (!matchesPublication(watch.publication, publication)) {
      this.#checkoutFailed(
        { directory, reference },
        attempt,
        {
          code: "checkout_audience",
          reason: "The thread's organization or visibility in Delta doesn't match the saved destination.",
          retryable: false,
        },
        effects,
        notices,
      );
      return;
    }

    const opId = this.#allocOp();
    this.#state.checkouts[directory] = { tag: "opening", reference, opId, attempt };
    effects.push({
      tag: "connect_checkout",
      opId,
      threadId,
      publication,
      worktrees: watch.worktrees,
      checkout: { directory, reference },
    });
  }

  #checkoutFailed(
    { directory, reference }: CheckoutTarget,
    attempt: number,
    error: CommandError,
    effects: Effect[],
    notices: Notice[],
  ): void {
    if (this.#state.tag !== "active") return;

    if (error.retryable) {
      const opId = this.#allocOp();
      this.#state.checkouts[directory] = { tag: "backoff", reference, opId, attempt };
      effects.push({
        tag: "schedule_timer",
        opId,
        at: this.#clock.now() + backoffDelayMs(attempt),
        event: { tag: "retry_connect_checkout", directory, opId },
      });
    } else {
      this.#state.checkouts[directory] = { tag: "blocked", reference };
      notices.push({ tag: "checkout_failed", directory, error: toFailure(error) });
    }
  }

  #startWatch(attempt: number, effects: Effect[]): void {
    if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") return;

    const opId = this.#allocOp();
    this.#state.thread.watch = { tag: "connecting", opId, attempt };
    effects.push({
      tag: "watch_thread",
      opId,
      threadId: this.#state.thread.threadId,
      producerId: this.#state.producerId,
    });
  }

  #allocOp(): OpId {
    return opId(this.#nextOpId++);
  }
}

function matchesPublication(watched: WatchedPublication | null, requested: Publication): boolean {
  return watched?.organizationId === requested.organizationId && watched.visibility === requested.visibility;
}

export function threadUrlOf(state: Readonly<SessionState>): string | null {
  switch (state.tag) {
    case "unbound":
      return null;

    case "paused":
      return state.binding.tag === "accepted" ? state.binding.url : null;

    case "active": {
      const { thread } = state;
      if (thread.tag === "ready") {
        return thread.url;
      }
      return thread.binding.tag === "accepted" ? thread.binding.url : null;
    }
  }
}

const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

function backoffDelayMs(attempt: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_MS);
}

function toFailure({ code, reason }: Failure): Failure {
  return { code, reason };
}

function cancelWatch(watch: WatchState, effects: Effect[]): void {
  if ("opId" in watch) {
    effects.push({ tag: "cancel", opId: watch.opId });
  }
}

function cancelCheckouts(checkouts: Readonly<Record<string, CheckoutState>>, effects: Effect[]): void {
  for (const checkout of Object.values(checkouts)) {
    if ("opId" in checkout) {
      effects.push({ tag: "cancel", opId: checkout.opId });
    }
  }
}

function idleCheckouts(checkouts: Readonly<Record<string, CheckoutBinding>>): Record<string, CheckoutState> {
  return Object.fromEntries(
    Object.entries(checkouts).map(([directory, { reference }]) => [directory, { tag: "idle", reference }]),
  );
}

function bindingOf(thread: ThreadState): ThreadBinding {
  return thread.tag === "ready" ? { tag: "accepted", threadId: thread.threadId, url: thread.url } : thread.binding;
}

function parseSessionState(value: unknown): Result<SessionState, string> {
  if (!isRecord(value)) return err("expected an object");
  if (typeof value.tag !== "string") return err("missing string tag");
  if (value.tag === "unbound") return ok({ tag: "unbound" });
  if (value.tag !== "paused" && value.tag !== "active") return err(`unknown tag "${value.tag}"`);
  if (!isNonEmptyString(value.producerId)) return err("invalid producerId");

  const cursor = parseCursor(value.cursor);
  if (!cursor.ok) return cursor;

  const checkouts = parseCheckouts(value.checkouts);

  // Old local bindings never approved an organization. Preserve them without uploading on restore.
  let publication: Publication | null = null;
  if (value.publication !== undefined && value.publication !== null) {
    const { publication: target } = value;
    if (!isRecord(target) || !isNonEmptyString(target.organizationId) || !isVisibility(target.visibility)) {
      return err("invalid publication");
    }

    const organizationName =
      target.organizationName === undefined || target.organizationName === null
        ? null
        : isNonEmptyString(target.organizationName)
          ? target.organizationName
          : undefined;
    if (organizationName === undefined) return err("invalid publication.organizationName");

    publication = { organizationId: target.organizationId, organizationName, visibility: target.visibility };
  }

  const producer = producerId(value.producerId);
  if (value.tag === "paused") {
    const binding = parseBinding(value.binding, value.threadId);
    if (!binding.ok) return binding;
    if (binding.value.tag === "accepted" && publication === null) return err("missing accepted publication");
    const error = parseOptionalFailure(value.error);
    if (!error.ok) return err(`invalid paused.error: ${error.error}`);

    return ok({
      tag: "paused",
      producerId: producer,
      publication,
      binding: binding.value,
      cursor: cursor.value,
      error: error.value,
      checkouts,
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
      checkouts: {},
    });
  }

  return ok({
    tag: "active",
    producerId: producer,
    publication,
    thread: thread.value,
    cursor: cursor.value,
    checkouts: idleCheckouts(checkouts),
  });
}

function parseCheckouts(saved: unknown): Record<string, CheckoutBinding> {
  if (!isRecord(saved)) return {};

  const bindings: [string, CheckoutBinding][] = [];
  for (const [directory, value] of Object.entries(saved)) {
    if (!isRecord(value) || !isNonEmptyString(directory)) continue;
    if (value.reference !== null && !isNonEmptyString(value.reference)) continue;

    bindings.push([
      directory,
      {
        reference: value.reference === null ? null : worktreeRef(value.reference),
      },
    ]);
  }
  return Object.fromEntries(bindings);
}

function parseThreadState(value: unknown): Result<ThreadState, string> {
  if (!isRecord(value)) return err("expected an object");
  if (typeof value.tag !== "string") return err("missing string tag");

  switch (value.tag) {
    case "creating": {
      if (!isPositiveSafeInt(value.opId)) return err("invalid creating.opId");
      if (!isPositiveSafeInt(value.attempt)) return err("invalid creating.attempt");
      const binding = parseBinding(value.binding, value.existingId ?? null);
      if (!binding.ok) return binding;
      const lastError = parseOptionalFailure(value.lastError);
      if (!lastError.ok) return err(`invalid creating.lastError: ${lastError.error}`);

      return ok({
        tag: "creating",
        opId: opId(value.opId),
        attempt: value.attempt,
        binding: binding.value,
        lastError: lastError.value,
      });
    }

    case "create_backoff":
    case "backoff": {
      if (!isPositiveSafeInt(value.opId)) return err(`invalid ${value.tag}.opId`);
      if (!isPositiveSafeInt(value.attempt)) return err(`invalid ${value.tag}.attempt`);
      const binding = parseBinding(value.binding, value.existingId ?? null);
      if (!binding.ok) return binding;
      const error = parseOptionalFailure(value.error);
      if (!error.ok) return err(`invalid ${value.tag}.error: ${error.error}`);

      return ok({
        tag: "backoff",
        opId: opId(value.opId),
        attempt: value.attempt,
        binding: binding.value,
        error: error.value ?? { code: null, reason: "" },
      });
    }

    case "ready": {
      const id = value.threadId ?? value.id;
      if (!isNonEmptyString(id)) return err("invalid ready.threadId");

      const url = value.url ?? (isRecord(value.link) && value.link.tag === "ready" ? value.link.url : null);

      return ok({
        tag: "ready",
        threadId: threadId(id),
        recording: { tag: "idle" },
        url: isNonEmptyString(url) ? url : null,
        watch: { tag: "unavailable" },
        upload: null,
      });
    }

    default:
      return err(`unknown tag "${value.tag}"`);
  }
}

function parseOptionalFailure(value: unknown): Result<Failure | null, string> {
  if (value === undefined || value === null) return ok(null);
  if (typeof value === "string") return ok({ code: null, reason: value });
  if (!isRecord(value) || typeof value.reason !== "string") return err("expected a failure object");
  if (value.code !== undefined && value.code !== null && typeof value.code !== "string") {
    return err("invalid code");
  }

  return ok({ code: value.code ?? null, reason: value.reason });
}

function parseBinding(value: unknown, oldThreadId: unknown): Result<ThreadBinding, string> {
  const binding = value === undefined ? { tag: "pending", threadId: oldThreadId } : value;
  if (!isRecord(binding)) return err("invalid thread binding");

  if (binding.tag === "accepted" && isNonEmptyString(binding.threadId)) {
    const url =
      binding.url === undefined || binding.url === null
        ? null
        : isNonEmptyString(binding.url)
          ? binding.url
          : undefined;
    if (url === undefined) return err("invalid thread binding url");

    return ok({ tag: "accepted", threadId: threadId(binding.threadId), url });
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
