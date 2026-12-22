import { entryId, matchesWorktreeRef, opId, producerId, threadId, worktreeRef } from "./ids.ts";
import type { EntryId, LeaseId, OpId, ProducerId, ThreadId, WorktreeRef } from "./ids.ts";
import { isNonEmptyString, isPositiveSafeInt, isRecord } from "./json.ts";
import type { LandMetadataField } from "./land-result.ts";

export type SavedThreadState =
  | {
      tag: "active";
      mode: "shared";
      producerId: ProducerId;
      origin: ThreadOrigin;
      binding: ThreadBinding;
      cursor: RecordingCursor;
      checkouts: Record<string, SavedCheckout>;
    }
  | {
      tag: "paused";
      mode: "shared";
      producerId: ProducerId;
      origin: ThreadOrigin | null;
      binding: ThreadBinding;
      cursor: RecordingCursor;
      error: Failure | null;
      checkouts: Record<string, SavedCheckout>;
    }
  | {
      tag: "active";
      mode: "joined";
      producerId: ProducerId;
      threadId: ThreadId;
      url: string | null;
      cursor: RecordingCursor;
      owner: string;
      checkouts: Record<string, SavedCheckout>;
    }
  | {
      tag: "paused";
      mode: "joined";
      producerId: ProducerId;
      threadId: ThreadId;
      url: string | null;
      cursor: RecordingCursor;
      owner: string;
      checkouts: Record<string, SavedCheckout>;
    };

export type ForkPoint =
  { tag: "recorded"; after: string; externalId: ProducerId } | { tag: "watch_item"; itemId: string };

export type ForkOrigin = {
  parentThreadId: ThreadId;
  point: ForkPoint;
  withoutWorktrees: boolean;
  name: string | null;
};

export type ThreadOrigin =
  | { tag: "root"; publication: Publication }
  | { tag: "fork"; fork: ForkOrigin }
  | {
      tag: "subagent";
      parentThreadId: ThreadId;
      name: string;
      fork: { point: ForkPoint; copiedThrough: EntryId } | null;
    };

export type ThreadState =
  | { tag: "unbound" }
  | {
      tag: "choosing_destination";
      opId: OpId;
      producerId: ProducerId;
      previous: { tag: "unbound" } | Extract<SavedThreadState, { tag: "paused"; mode: "shared" }>;
    }
  | Extract<SavedThreadState, { tag: "paused" }>
  | {
      tag: "active";
      producerId: ProducerId;
      thread: ThreadConnectionState;
      cursor: RecordingCursor;
    };

// TODO: Observe subagents and thread metadata on the watch.
export type ThreadConnectionState =
  | {
      tag: "creating";
      opId: OpId;
      attempt: number;
      origin: ThreadOrigin;
      binding: ThreadBinding;
      lastError: Failure | null;
      checkouts: Record<string, SavedCheckout>;
    }
  | {
      tag: "backoff";
      opId: OpId;
      attempt: number;
      origin: ThreadOrigin;
      binding: ThreadBinding;
      error: Failure;
      checkouts: Record<string, SavedCheckout>;
    }
  | {
      tag: "ready";
      threadId: ThreadId;
      recording: RecordingState;
      url: string | null;
      watch: WatchState;
      upload: UploadState;
      mounts: ReadyMounts;
    };

type Placement = { directory: string; shared: boolean };
type ChildCheckout =
  | { tag: "discovering" | "backoff"; opId: OpId; attempt: number; previous: Record<string, SavedCheckout> }
  | { tag: "blocked"; previous: Record<string, SavedCheckout> }
  | { tag: "closed"; release: OpId | null; previous: Record<string, SavedCheckout> }
  | { tag: "located"; checkout: Placement | null };

type Checkouts = {
  tag: "checkouts";
  origin: ThreadOrigin;
  checkouts: Record<string, CheckoutState>;
  child?: ChildCheckout;
};

export type ReadyMounts =
  | Checkouts
  | {
      tag: "thread";
      owner: string;
      state: ThreadMountState;
      // Only explicit local checkouts and pending detaches belong to Pi.
      checkouts: Record<string, CheckoutState>;
      child?: never;
    };

export type MountedCheckout = { reference: WorktreeRef; directory: string; name: string };

export type ThreadMountState =
  | { tag: "mounting"; opId: OpId; attempt: number }
  | { tag: "mounted"; opId: OpId; worktrees: readonly MountedCheckout[] }
  | { tag: "backoff"; opId: OpId; attempt: number }
  | { tag: "blocked" };

type ThreadBinding =
  { tag: "pending"; threadId: ThreadId | null } | { tag: "accepted"; threadId: ThreadId; url: string | null };

type UploadState = { tag: "queued" | "uploading" | "uploaded" } | { tag: "failed"; error: Failure | null } | null;

export type WatchUpdate =
  | { tag: "live" }
  | { tag: "presence"; count: number }
  | { tag: "turn"; turn: { user: string | null } | null }
  | { tag: "turn_superseded"; sequence: number }
  | { tag: "url"; url: string | null }
  | { tag: "upload"; upload: UploadState }
  | { tag: "publication"; publication: WatchedPublication | null }
  | { tag: "worktrees"; worktrees: readonly WorktreeRef[] }
  | { tag: "remote_message"; message: RemoteMessage };

export type RemoteOutputBlock = { tag: "text" | "diff"; text: string };

export const OVERSIZED_TRUNCATION_NOTICE = "\n[Truncated: exceeds Delta's size limit]";

export type RemoteMessage = { id: string } & (
  | { tag: "recovery_fork"; text: string }
  | ({ author: { name: string | null; userId: string | null } } & (
      | { tag: "message"; agent: boolean; text: string; turnId?: string }
      | {
          tag: "comment";
          deliveredWith?: string;
          agent: boolean;
          chain: string | null;
          afterId: string | null;
          target:
            | {
                kind: "file";
                worktree: WorktreeRef | null;
                path: string;
                lines: readonly { first: number; last: number }[];
              }
            | { kind: "transcript" }
            | null;
          quote: string | null;
          text: string;
        }
      | {
          tag: "transcript_item";
          kind: "thinking" | "agent_note" | "external_edits";
          label: string;
          text: string;
          omittedViewOnlyChanges?: true;
        }
      | { tag: "land_result"; text: string; metadata: readonly LandMetadataField[] }
      | {
          tag: "tool_output";
          turnId?: string;
          kind: "tool_call" | "shell";
          title: string;
          status: string;
          blocks: readonly RemoteOutputBlock[];
          truncated?: true;
        }
    ))
);

type WatchState =
  | { tag: "idle" | "unavailable" }
  | { tag: "connecting" | "backoff"; opId: OpId; attempt: number }
  | {
      tag: "live";
      opId: OpId;
      count: number;
      turn: { user: string | null } | null;
      publication: WatchedPublication | null;
      worktrees: readonly WorktreeRef[] | null;
    };

type CheckoutState =
  | { tag: "blocked"; reference: WorktreeRef | null }
  | { tag: "waiting"; reference: WorktreeRef | null; attempt: number }
  | { tag: "backoff"; reference: WorktreeRef | null; opId: OpId; attempt: number }
  | { tag: "opening"; reference: WorktreeRef | null; opId: OpId; attempt: number; leaseId?: LeaseId }
  | { tag: "mounted"; reference: WorktreeRef; opId: OpId; leaseId?: LeaseId }
  | { tag: "detaching" | "detach_backoff"; reference: WorktreeRef; opId: OpId; attempt: number }
  | { tag: "detach_blocked"; reference: WorktreeRef };

type SavedCheckout = { reference: WorktreeRef | null } | { reference: WorktreeRef; detach: true };

type RecordingState =
  | { tag: "idle" }
  | { tag: "recording"; opId: OpId; attempt: number; dirty: boolean; lastError: Failure | null }
  | { tag: "backoff"; opId: OpId; attempt: number; error: Failure }
  | { tag: "blocked"; error: Failure };

export type RecordingCursor = {
  readonly entryId: string | null;
  readonly sequence: number;
  // Saved before sending running; kept until the matching idle record is acknowledged.
  readonly turn?: { readonly id: string; readonly sequence: number };
};

type SharedRecording = Omit<Extract<SavedThreadState, { tag: "active"; mode: "shared" }>, "tag" | "mode" | "binding">;
type JoinedRecording = Omit<Extract<SavedThreadState, { tag: "active"; mode: "joined" }>, "tag" | "mode">;

export type Publication = { organizationId: string; organizationName: string | null; visibility: Visibility };
export type Visibility = "private" | "organization";
type WatchedPublication = Pick<Publication, "organizationId" | "visibility">;

type SharePlan = { tag: "new" } | { tag: "pick_destination" } | { tag: "resume" };
type ShareRefusal = { tag: "share_destination_set" | "already_syncing" | "share_in_progress" };
type LinkUnavailable = { tag: "session_unshared" | "link_no_destination" | "link_pending" };

export type Invitation = { email: string; failure: string | null };
export type ShareRequest = { publication: Publication | null; confirmed: boolean; emails: readonly string[] };

export type ThreadEvent =
  | ({ tag: "choose_destination"; producerId: ProducerId } & ShareRequest)
  | { tag: "invite_result"; opId: OpId; result: Result<Invitation[], CommandError> }
  | {
      tag: "choose_destination_result";
      opId: OpId;
      result: Result<
        { publication: Publication; checkoutDirectories: string[]; emails: readonly string[] } | null,
        string
      >;
    }
  | {
      tag: "share";
      producerId: ProducerId;
      publication: Publication;
      checkoutDirectories?: readonly string[];
      explicitDestination?: boolean;
    }
  | { tag: "fork"; producerId: ProducerId; fork: ForkOrigin }
  | { tag: "create_thread_result"; opId: OpId; result: Result<ThreadId, CommandError> }
  | { tag: "retry_create_thread"; opId: OpId }
  | { tag: "check_messages" }
  | {
      tag: "record_messages_result";
      opId: OpId;
      cursor: RecordingCursor;
      result: Result<void, CommandError>;
      needsAnotherPass: boolean;
      fencedTurns?: readonly number[];
    }
  | { tag: "retry_record_messages"; opId: OpId }
  | { tag: "watch_requested"; requested: boolean }
  | { tag: "thread_watch_update"; opId: OpId; update: WatchUpdate }
  | { tag: "thread_watch_ended"; opId: OpId; error: CommandError }
  | { tag: "retry_thread_watch"; opId: OpId }
  | { tag: "discover_checkout_result"; opId: OpId; result: Result<Placement | null, CommandError> }
  | { tag: "retry_discovery"; opId: OpId }
  | { tag: "checkout_lease"; directory: string; opId: OpId; leaseId: LeaseId }
  | { tag: "release_checkout_result"; opId: OpId; result: Result<boolean, CommandError> }
  | { tag: "attach_checkout"; directory: string }
  | { tag: "connect_checkout_result"; directory: string; opId: OpId; result: Result<WorktreeRef, CommandError> }
  | { tag: "checkout_mount_ended"; directory: string; opId: OpId; error: CommandError }
  | { tag: "retry_checkout"; directory: string; opId: OpId }
  | { tag: "detach_checkout"; directory: string }
  | { tag: "detach_checkout_result"; directory: string; opId: OpId; result: Result<void, CommandError> }
  | { tag: "mount_thread_result"; opId: OpId; result: Result<readonly MountedCheckout[], CommandError> }
  | { tag: "thread_mount_ended"; opId: OpId; error: CommandError }
  | { tag: "retry_thread_mount"; opId: OpId }
  | { tag: "pause" }
  | { tag: "resume" }
  | { tag: "close" };

export type Effect =
  | { tag: "discover_checkout"; opId: OpId }
  | { tag: "release_checkout"; opId: OpId; leaseId: LeaseId }
  | ({
      tag: "choose_destination";
      opId: OpId;
      findCheckout: boolean;
    } & ShareRequest)
  | { tag: "invite"; opId: OpId; threadId: ThreadId; emails: readonly string[] }
  | { tag: "create_thread"; opId: OpId; producerId: ProducerId; origin: ThreadOrigin; binding: ThreadBinding }
  | { tag: "record_messages"; opId: OpId; threadId: ThreadId; producerId: ProducerId; cursor: RecordingCursor }
  | { tag: "end_turn_recording" }
  | { tag: "finish_recorded_turn"; opId: OpId; threadId: ThreadId; producerId: ProducerId; cursor: RecordingCursor }
  | { tag: "abort_turn"; id: string }
  | {
      tag: "watch_thread";
      opId: OpId;
      threadId: ThreadId;
      producerId: ProducerId;
      forkedFrom: ThreadId | null;
    }
  | { tag: "deliver_remote_message"; message: RemoteMessage }
  | {
      tag: "connect_checkout";
      opId: OpId;
      threadId: ThreadId;
      organizationId: string;
      worktrees: readonly WorktreeRef[];
      ensureAttachment: boolean;
      checkout: { directory: string; reference: WorktreeRef | null };
    }
  | { tag: "detach_checkout"; opId: OpId; threadId: ThreadId; directory: string; reference: WorktreeRef }
  | { tag: "mount_thread"; opId: OpId; threadId: ThreadId; owner: string }
  /** Await the bounded request before stopping the mount on clean close. */
  | { tag: "release_thread_checkouts"; threadId: ThreadId; owner: string }
  | { tag: "schedule_timer"; opId: OpId; at: number; event: Extract<ThreadEvent, { tag: `retry_${string}` }> }
  | { tag: "cancel"; opId: OpId };

export type Notice =
  | { tag: "invitations"; results: Invitation[] }
  | { tag: "invite_failed"; error: Failure }
  | { tag: "invite_pending" }
  | { tag: "destination_failed"; reason: string }
  | { tag: "share_cancelled" }
  | { tag: "thread_create_failed"; error: Failure; retry: "share" | "resume" }
  | { tag: "record_messages_failed"; error: Failure }
  | { tag: "activity_failed"; error: Failure }
  | { tag: "checkout_failed"; directory: string; error: Failure }
  | { tag: "checkout_discovery_failed"; error: Failure }
  | { tag: "checkout_incomplete" }
  | { tag: "checkout_release_failed"; reason: string }
  | { tag: "checkout_detached"; directory: string }
  | { tag: "checkout_stopped"; directory: string }
  | { tag: "checkout_detach_failed"; directory: string; error: Failure }
  | { tag: "thread_mount_failed"; error: Failure }
  | ShareRefusal
  | LinkUnavailable
  | { tag: "resume_no_destination" | "pause_unshared" | "sync_paused" | "sync_resuming" }
  | { tag: "already_paused"; retry: "share" | "resume" }
  | {
      tag:
        | "attach_unshared"
        | "attach_paused"
        | "attach_connecting"
        | "checkout_already_mounted"
        | "checkout_already_opening"
        | "checkout_detach_pending"
        | "checkout_not_found"
        | "detach_not_ready";
    };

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

export class Thread {
  #state: ThreadState;
  #clock: Clock;
  #watchRequested: boolean;
  // Invitations are one-shot user actions, never replayed on restore or resume.
  #invitation: { tag: "waiting"; emails: readonly string[] } | { tag: "sending"; opId: OpId } | null = null;
  #nextOpId = 1;

  constructor(clock: Clock, watchRequested = true) {
    this.#state = { tag: "unbound" };
    this.#clock = clock;
    this.#watchRequested = watchRequested;
  }

  static restore(
    saved: unknown,
    clock: Clock,
    watchRequested = true,
  ): Result<{ thread: Thread; effects: Effect[] }, string> {
    const parsed = parseSavedThreadState(saved);
    if (!parsed.ok) return parsed;

    const thread = new Thread(clock, watchRequested);
    const effects: Effect[] = [];

    switch (parsed.value.tag) {
      case "paused":
        thread.#state = parsed.value;
        break;

      case "active":
        if (parsed.value.mode === "joined") {
          thread.#enterJoined(parsed.value, effects);
        } else {
          thread.#resumeShared(parsed.value, parsed.value.binding, effects);
        }
        break;
    }

    thread.#updateWatch(effects);
    return { ok: true, value: { thread, effects } };
  }

  get state(): Readonly<ThreadState> {
    return this.#state;
  }

  toSavedState(): SavedThreadState | null {
    const state = this.#state.tag === "choosing_destination" ? this.#state.previous : this.#state;
    if (state.tag === "unbound") return null;
    if (state.tag === "paused") return state;

    const { producerId, cursor, thread } = state;
    if (thread.tag === "ready" && thread.mounts.tag === "thread") {
      return {
        tag: "active",
        mode: "joined",
        producerId,
        threadId: thread.threadId,
        url: thread.url,
        cursor,
        owner: thread.mounts.owner,
        checkouts: savedCheckouts(thread.mounts),
      };
    }

    return {
      tag: "active",
      mode: "shared",
      ...sharedRecordingOf(state),
      binding: bindingOf(thread),
    };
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
    if (state.tag === "choosing_destination") return err({ tag: "share_in_progress" });
    const destinationSet = state.tag === "active" || state.mode === "joined" || state.origin !== null;
    if (explicitDestination && destinationSet) return err({ tag: "share_destination_set" });
    if (this.isSyncing) return err({ tag: "already_syncing" });
    return ok(destinationSet ? { tag: "resume" } : { tag: "pick_destination" });
  }

  threadLink(): Result<string, LinkUnavailable> {
    const state = this.#state.tag === "choosing_destination" ? this.#state.previous : this.#state;
    if (state.tag === "unbound") return err({ tag: "session_unshared" });
    if (state.tag === "paused" && state.mode === "shared" && state.origin === null) {
      return err({ tag: "link_no_destination" });
    }
    const url = this.url;
    return url === null ? err({ tag: "link_pending" }) : ok(url);
  }

  step(event: ThreadEvent): StepResult {
    const effects: Effect[] = [];
    const notices: Notice[] = [];

    // Releasing the lease ends the mount stream. Its exit must not schedule a remount.
    const mounts =
      this.#state.tag === "active" && this.#state.thread.tag === "ready" ? this.#state.thread.mounts : null;
    if (mounts?.tag === "checkouts" && mounts.child?.tag === "closed") {
      if (event.tag === "release_checkout_result" && event.opId === mounts.child.release) {
        mounts.child.release = null;
        if (!event.result.ok || !event.result.value) {
          notices.push({
            tag: "checkout_release_failed",
            reason: event.result.ok ? "Another owner is still syncing this checkout." : event.result.error.reason,
          });
        }
      }
      return { effects, notices };
    }
    if (event.tag === "release_checkout_result") return { effects, notices };

    switch (event.tag) {
      case "choose_destination": {
        if (event.emails.length && event.publication === null) {
          if (this.#invitation || this.#state.tag === "choosing_destination") {
            notices.push({ tag: "share_in_progress" });
            break;
          }

          const saved = this.toSavedState();
          const id = boundThreadId(saved);
          if (id !== null) {
            this.#invite(id, event.emails, effects);
            break;
          }
          if (saved?.mode === "shared" && saved.origin !== null) {
            notices.push({ tag: "invite_pending" });
            break;
          }
        }

        const plan = this.planShare(event.publication !== null);
        if (!plan.ok) {
          notices.push(plan.error);
          break;
        }
        if (plan.value.tag === "resume") return this.step({ tag: "resume" });

        const previous = this.#state;
        if (previous.tag !== "unbound" && !(previous.tag === "paused" && previous.mode === "shared")) break;

        const opId = this.#allocOp();
        this.#state = { tag: "choosing_destination", opId, producerId: event.producerId, previous };
        effects.push({
          tag: "choose_destination",
          opId,
          publication: event.publication,
          findCheckout: previous.tag === "unbound",
          emails: event.emails,
          confirmed: event.confirmed,
        });
        break;
      }

      case "choose_destination_result": {
        const choice = this.#state;
        if (choice.tag !== "choosing_destination" || choice.opId !== event.opId) break;

        this.#state = choice.previous;
        if (!event.result.ok) {
          notices.push({ tag: "destination_failed", reason: event.result.error });
        } else if (event.result.value !== null) {
          const { emails, publication, checkoutDirectories } = event.result.value;
          if (emails.length) {
            this.#invitation = { tag: "waiting", emails };
          }
          return this.step({ tag: "share", producerId: choice.producerId, publication, checkoutDirectories });
        }
        break;
      }

      case "invite_result": {
        if (this.#invitation?.tag !== "sending" || this.#invitation.opId !== event.opId) break;
        this.#invitation = null;
        notices.push(
          event.result.ok
            ? { tag: "invitations", results: event.result.value }
            : { tag: "invite_failed", error: toFailure(event.result.error) },
        );
        break;
      }

      case "share": {
        const plan = this.planShare(event.explicitDestination === true);
        if (!plan.ok) {
          notices.push(plan.error);
          break;
        }

        switch (this.#state.tag) {
          case "choosing_destination":
            break;

          case "unbound":
            this.#ensureThread(
              {
                producerId: event.producerId,
                origin: { tag: "root", publication: event.publication },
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
            if (this.#state.mode === "joined") {
              this.#enterJoined(this.#state, effects);
              break;
            }
            const { producerId, origin, binding, cursor, checkouts } = this.#state;
            this.#ensureThread(
              {
                producerId,
                origin: origin ?? { tag: "root", publication: event.publication },
                cursor,
                checkouts,
              },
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
                this.#ensureThread(sharedRecordingOf(this.#state), thread.binding, effects, thread.attempt);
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
                    if (thread.mounts.tag === "thread") {
                      this.#startRecordingPass(1, null, effects);
                      if (thread.watch.tag === "backoff" || thread.watch.tag === "unavailable") {
                        cancelWatch(thread.watch, effects);
                        this.#startWatch(1, effects);
                      }
                      if (thread.mounts.state.tag === "backoff" || thread.mounts.state.tag === "blocked") {
                        cancelThreadMount(thread.mounts.state, effects);
                        this.#startThreadMount(1, effects);
                      }
                    } else {
                      cancelWatch(thread.watch, effects);
                      cancelCheckouts(thread.mounts, effects);
                      this.#ensureThread(sharedRecordingOf(this.#state), bindingOf(thread), effects);
                    }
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

      case "fork": {
        if (this.#state.tag !== "unbound") break;

        this.#ensureThread(
          {
            producerId: event.producerId,
            origin: { tag: "fork", fork: event.fork },
            cursor: { entryId: null, sequence: 1 },
            checkouts: {},
          },
          { tag: "pending", threadId: null },
          effects,
        );
        break;
      }

      case "create_thread_result": {
        if (this.#state.tag !== "active") break;
        if (this.#state.thread.tag !== "creating" || this.#state.thread.opId !== event.opId) break;

        const { attempt, origin, binding, checkouts } = this.#state.thread;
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
          this.#enterReady(sharedRecordingOf(this.#state), result.value, url, effects);
          if (this.#invitation?.tag === "waiting") {
            this.#invite(result.value, this.#invitation.emails, effects);
          }
        } else if (result.error.retryable) {
          const timerOpId = this.#allocOp();
          const retryAt = this.#clock.now() + backoffDelayMs(attempt);

          this.#state.thread = {
            tag: "backoff",
            opId: timerOpId,
            attempt,
            origin,
            binding,
            error: toFailure(result.error),
            checkouts,
          };

          effects.push({
            tag: "schedule_timer",
            opId: timerOpId,
            at: retryAt,
            event: { tag: "retry_create_thread", opId: timerOpId },
          });
        } else {
          const error = toFailure(result.error);
          this.#invitation = null;
          this.#pause(this.#state, error);
          notices.push({
            tag: "thread_create_failed",
            error,
            retry: binding.tag === "pending" && origin.tag === "root" ? "share" : "resume",
          });
        }
        break;
      }

      case "retry_create_thread": {
        if (this.#state.tag !== "active") break;
        if (this.#state.thread.tag !== "backoff" || this.#state.thread.opId !== event.opId) break;

        this.#ensureThread(
          sharedRecordingOf(this.#state),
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

        const { turn } = this.#state.cursor;
        if (turn !== undefined && event.fencedTurns?.includes(turn.sequence)) {
          effects.push({ tag: "abort_turn", id: turn.id });
        }
        this.#state.cursor = event.cursor;

        if (event.result.ok) {
          this.#state.thread.recording = { tag: "idle" };

          if (recording.dirty || event.needsAnotherPass) {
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

      case "watch_requested":
        this.#watchRequested = event.requested;
        break;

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
                turn: null,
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
              watch.turn = update.turn;
            }
            break;

          case "turn_superseded": {
            const { turn } = this.#state.cursor;
            if (turn?.sequence === update.sequence) {
              effects.push({ tag: "abort_turn", id: turn.id });
            }
            break;
          }

          case "url":
            thread.url = update.url;
            break;

          case "upload":
            thread.upload = update.upload;
            break;

          case "publication":
            if (watch.tag === "live") {
              const previous = watch.publication;
              watch.publication = update.publication;
              if (!matchesPublication(previous, watch.publication)) {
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
          notices.push({ tag: "activity_failed", error: toFailure(event.error) });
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

      case "retry_discovery":
      case "discover_checkout_result": {
        if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") break;
        const { mounts } = this.#state.thread;
        if (mounts.tag !== "checkouts") break;
        const discovery = mounts.child;
        if (!discovery || !("opId" in discovery) || discovery.opId !== event.opId) break;
        const { previous, attempt } = discovery;
        if (event.tag === "retry_discovery") {
          if (discovery.tag === "backoff") {
            this.#discoverCheckout(mounts, previous, attempt + 1, effects);
          }
          break;
        }
        if (discovery.tag !== "discovering") break;
        if (!event.result.ok) {
          const { error } = event.result;
          if (error.retryable) {
            const opId = this.#allocOp();
            mounts.child = { tag: "backoff", opId, previous, attempt };
            effects.push({
              tag: "schedule_timer",
              opId,
              at: this.#clock.now() + backoffDelayMs(attempt),
              event: { tag: "retry_discovery", opId },
            });
          } else {
            mounts.child = { tag: "blocked", previous };
            notices.push({ tag: "checkout_discovery_failed", error: toFailure(error) });
          }
          break;
        }
        const checkout = event.result.value;
        mounts.child = { tag: "located", checkout };
        if (checkout) {
          const { directory } = checkout;
          const saved = previous[directory];
          mounts.checkouts[directory] =
            saved && "detach" in saved
              ? this.#startCheckoutDetach(this.#state.thread.threadId, directory, saved.reference, 1, effects)
              : { tag: "waiting", reference: saved?.reference ?? null, attempt: 1 };
          this.#connectWaitingCheckouts(effects, notices);
        }
        break;
      }

      case "checkout_lease": {
        if (!mounts) break;
        const checkout = mounts.checkouts[event.directory];
        if (checkout?.tag === "opening" && checkout.opId === event.opId && checkout.reference !== null) {
          checkout.leaseId ??= event.leaseId;
        }
        break;
      }

      case "attach_checkout": {
        const state = this.#state;
        if (state.tag === "choosing_destination") {
          notices.push({ tag: "attach_connecting" });
          break;
        }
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
        const { mounts } = state.thread;
        if (
          mounts.tag === "thread" &&
          mounts.state.tag === "mounted" &&
          mounts.state.worktrees.some((item) => item.directory === event.directory)
        ) {
          notices.push({ tag: "checkout_already_mounted" });
          break;
        }

        const discovery = state.thread.mounts.child;
        if (discovery && (discovery.tag !== "located" || discovery.checkout?.directory !== event.directory)) {
          notices.push({ tag: "attach_connecting" });
          break;
        }
        const { directory } = event;
        const checkout = state.thread.mounts.checkouts[directory];
        if (checkout !== undefined && referenceToDetach(checkout) !== null) {
          notices.push({ tag: "checkout_detach_pending" });
          break;
        }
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
        if (!mounts) break;

        const { directory, opId } = event;
        const { checkouts } = mounts;
        const checkout = checkouts[directory];
        if (checkout?.tag !== "opening" || checkout.opId !== opId) break;

        if (!event.result.ok) {
          this.#checkoutFailed(directory, checkout, checkout.attempt, event.result.error, effects, notices);
        } else if (checkout.reference === null) {
          // Record the prepared reference before letting the mount bind it to a directory.
          this.#startCheckoutConnection(
            { directory, reference: event.result.value },
            checkout.attempt,
            effects,
            notices,
            true,
          );
        } else {
          checkouts[directory] = { tag: "mounted", reference: event.result.value, opId, leaseId: checkout.leaseId };
        }
        break;
      }

      case "checkout_mount_ended": {
        if (!mounts) break;

        const { directory, opId } = event;
        const checkout = mounts.checkouts[directory];
        if (checkout?.tag === "mounted" && checkout.opId === opId) {
          this.#checkoutFailed(directory, checkout, 1, event.error, effects, notices);
        }
        break;
      }

      case "retry_checkout": {
        if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") break;

        const { directory, opId } = event;
        const { threadId } = this.#state.thread;
        const { checkouts } = this.#state.thread.mounts;
        const checkout = checkouts[directory];
        if (checkout?.tag === "detach_backoff" && checkout.opId === opId) {
          checkouts[directory] = this.#startCheckoutDetach(
            threadId,
            directory,
            checkout.reference,
            checkout.attempt + 1,
            effects,
          );
        } else if (checkout?.tag === "backoff" && checkout.opId === opId) {
          this.#startCheckoutConnection(
            { directory, reference: checkout.reference },
            checkout.attempt + 1,
            effects,
            notices,
          );
        }
        break;
      }

      case "detach_checkout": {
        const state = this.#state;
        if (state.tag !== "active" || state.thread.tag !== "ready") {
          notices.push({ tag: "detach_not_ready" });
          break;
        }

        const { directory } = event;
        const { threadId } = state.thread;
        const { checkouts } = state.thread.mounts;
        const checkout = checkouts[directory];

        if (checkout === undefined) {
          const managed = joinedCheckouts(state.thread.mounts).find((item) => item.directory === directory);
          if (managed) {
            checkouts[directory] = this.#startCheckoutDetach(threadId, directory, managed.reference, 1, effects);
          } else {
            notices.push({ tag: "checkout_not_found" });
          }
          break;
        }

        switch (checkout.tag) {
          case "detaching":
            notices.push({ tag: "checkout_detach_pending" });
            return { effects, notices };

          case "opening":
          case "backoff":
          case "mounted":
          case "detach_backoff":
            effects.push({ tag: "cancel", opId: checkout.opId });
            break;

          case "waiting":
          case "blocked":
          case "detach_blocked":
            break;
        }

        const { reference } = checkout;
        const anotherCheckoutNeedsWorktree =
          reference !== null &&
          Object.entries(checkouts).some(([path, candidate]) => {
            if (path === directory || referenceToDetach(candidate) !== null) return false;

            const candidateReference = candidate.reference;
            if (candidateReference === null) return false;

            // Either checkout may still have the bare history reference from create.
            return (
              matchesWorktreeRef(reference, candidateReference) || matchesWorktreeRef(candidateReference, reference)
            );
          });

        if (reference === null || anotherCheckoutNeedsWorktree) {
          delete checkouts[directory];
          notices.push({ tag: "checkout_stopped", directory });
        } else {
          checkouts[directory] = this.#startCheckoutDetach(threadId, directory, reference, 1, effects);
        }
        break;
      }

      case "detach_checkout_result": {
        if (!mounts) break;

        const { directory, opId, result } = event;
        const { checkouts } = mounts;
        const checkout = checkouts[directory];
        if (checkout?.tag !== "detaching" || checkout.opId !== opId) break;

        if (result.ok) {
          delete checkouts[directory];
          if (mounts.tag === "thread" && mounts.state.tag === "mounted") {
            mounts.state.worktrees = mounts.state.worktrees.filter(
              (item) => !matchesWorktreeRef(checkout.reference, item.reference),
            );
          }
          notices.push({ tag: "checkout_detached", directory });
        } else {
          this.#checkoutFailed(directory, checkout, checkout.attempt, result.error, effects, notices);
        }
        break;
      }

      case "mount_thread_result": {
        if (
          this.#state.tag !== "active" ||
          this.#state.thread.tag !== "ready" ||
          this.#state.thread.mounts.tag !== "thread"
        ) {
          break;
        }

        const { mounts } = this.#state.thread;
        if (mounts.state.tag !== "mounting" || mounts.state.opId !== event.opId) break;

        if (event.result.ok) {
          mounts.state = { tag: "mounted", opId: event.opId, worktrees: event.result.value };
        } else {
          this.#threadMountFailed(mounts.state.attempt, event.result.error, effects, notices);
        }
        break;
      }

      case "thread_mount_ended": {
        if (
          this.#state.tag !== "active" ||
          this.#state.thread.tag !== "ready" ||
          this.#state.thread.mounts.tag !== "thread"
        ) {
          break;
        }

        const { mounts } = this.#state.thread;
        if (mounts.state.tag === "mounted" && mounts.state.opId === event.opId) {
          this.#threadMountFailed(1, event.error, effects, notices);
        }
        break;
      }

      case "retry_thread_mount": {
        if (
          this.#state.tag !== "active" ||
          this.#state.thread.tag !== "ready" ||
          this.#state.thread.mounts.tag !== "thread"
        ) {
          break;
        }

        const { mounts } = this.#state.thread;
        if (mounts.state.tag === "backoff" && mounts.state.opId === event.opId) {
          this.#startThreadMount(mounts.state.attempt + 1, effects);
        }
        break;
      }

      case "close": {
        const state = this.#state;
        if (state.tag === "active" && state.thread.tag !== "ready" && state.thread.origin.tag === "subagent") {
          notices.push({ tag: "checkout_incomplete" });
        }
        if (mounts?.tag === "checkouts" && mounts.child) {
          const placement = mounts.child.tag === "located" ? mounts.child.checkout : null;
          const checkout = placement && mounts.checkouts[placement.directory];
          let release: OpId | null = null;
          if (!placement?.shared && checkoutPending(mounts)) {
            notices.push({ tag: "checkout_incomplete" });
          }
          if (!placement?.shared && (checkout?.tag === "opening" || checkout?.tag === "mounted") && checkout.leaseId) {
            release = this.#allocOp();
            effects.push({ tag: "release_checkout", opId: release, leaseId: checkout.leaseId });
          }
          mounts.child = { tag: "closed", release, previous: savedCheckouts(mounts) };
          mounts.checkouts = {};
          return { effects, notices };
        }
        if (state.tag === "active" && state.thread.tag === "ready" && state.thread.mounts.tag === "thread") {
          const { threadId, mounts } = state.thread;
          if (mounts.state.tag === "mounted") {
            effects.push({ tag: "release_thread_checkouts", threadId, owner: mounts.owner });
          }
        }
        break;
      }

      case "pause": {
        if (this.#invitation?.tag === "sending") {
          effects.push({ tag: "cancel", opId: this.#invitation.opId });
        }
        this.#invitation = null;
        if (this.#state.tag === "choosing_destination") {
          effects.push({ tag: "cancel", opId: this.#state.opId });
          this.#state = this.#state.previous;
          notices.push({ tag: "share_cancelled" });
          break;
        }
        if (this.#state.tag === "unbound") {
          notices.push({ tag: "pause_unshared" });
          break;
        }
        if (this.#state.tag === "paused") {
          const retry = this.#state.mode === "shared" && this.#state.origin === null ? "share" : "resume";
          notices.push({ tag: "already_paused", retry });
          break;
        }

        effects.push({ tag: "end_turn_recording" });

        if (this.#state.thread.tag === "creating" || this.#state.thread.tag === "backoff") {
          effects.push({ tag: "cancel", opId: this.#state.thread.opId });
        }

        if (this.#state.thread.tag === "ready") {
          const { recording, watch, mounts } = this.#state.thread;
          const { cursor, producerId } = this.#state;
          if (recording.tag === "recording" || recording.tag === "backoff") {
            effects.push({ tag: "cancel", opId: recording.opId });
          }
          if (cursor.turn !== undefined) {
            effects.push({
              tag: "finish_recorded_turn",
              opId: this.#allocOp(),
              threadId: this.#state.thread.threadId,
              producerId,
              cursor,
            });
          }
          cancelWatch(watch, effects);
          cancelCheckouts(mounts, effects);
          if (mounts.tag === "thread") {
            cancelThreadMount(mounts.state, effects);
          }
        }

        this.#pause(this.#state, null);
        notices.push({ tag: "sync_paused" });
        break;
      }

      case "resume": {
        switch (this.#state.tag) {
          case "choosing_destination":
            notices.push({ tag: "share_in_progress" });
            break;

          case "unbound":
            notices.push({ tag: "session_unshared" });
            break;

          case "paused": {
            if (this.#state.mode === "joined") {
              this.#enterJoined(this.#state, effects);
            } else if (this.#state.origin !== null) {
              const { producerId, origin, binding, cursor, checkouts } = this.#state;
              this.#resumeShared({ producerId, origin, cursor, checkouts }, binding, effects);
            } else {
              notices.push({ tag: "resume_no_destination" });
              break;
            }

            notices.push({ tag: "sync_resuming" });
            break;
          }

          case "active": {
            const { thread } = this.#state;
            if (thread.tag === "backoff") {
              effects.push({ tag: "cancel", opId: thread.opId });
              this.#ensureThread(sharedRecordingOf(this.#state), thread.binding, effects);
            } else if (thread.tag === "ready") {
              if (thread.mounts.tag === "checkouts") {
                const discovery = thread.mounts.child;
                if (discovery?.tag === "backoff" || discovery?.tag === "blocked") {
                  if (discovery.tag === "backoff") {
                    effects.push({ tag: "cancel", opId: discovery.opId });
                  }
                  this.#discoverCheckout(thread.mounts, discovery.previous, 1, effects);
                }
              }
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

              if (
                thread.mounts.tag === "thread" &&
                (thread.mounts.state.tag === "backoff" || thread.mounts.state.tag === "blocked")
              ) {
                cancelThreadMount(thread.mounts.state, effects);
                this.#startThreadMount(1, effects);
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

    this.#updateWatch(effects);
    return { effects, notices };
  }

  #invite(threadId: ThreadId, emails: readonly string[], effects: Effect[]): void {
    const opId = this.#allocOp();
    this.#invitation = { tag: "sending", opId };
    effects.push({ tag: "invite", opId, threadId, emails });
  }

  #resumeShared(recording: SharedRecording, binding: ThreadBinding, effects: Effect[]): void {
    if (binding.tag === "pending") {
      this.#ensureThread(recording, binding, effects);
      return;
    }

    this.#enterReady(recording, binding.threadId, binding.url, effects);
  }

  #discoverCheckout(
    mounts: Checkouts,
    previous: Record<string, SavedCheckout>,
    attempt: number,
    effects: Effect[],
  ): void {
    const opId = this.#allocOp();
    mounts.child = { tag: "discovering", opId, attempt, previous };
    effects.push({ tag: "discover_checkout", opId });
  }

  #enterReady(recording: SharedRecording, id: ThreadId, url: string | null, effects: Effect[]): void {
    const { producerId, origin, cursor, checkouts } = recording;
    const mounts: Checkouts = { tag: "checkouts", origin, checkouts: {} };
    const ready: Extract<ThreadConnectionState, { tag: "ready" }> = {
      tag: "ready",
      threadId: id,
      recording: { tag: "idle" },
      url,
      watch: { tag: "idle" },
      upload: null,
      mounts,
    };
    this.#state = {
      tag: "active",
      producerId,
      thread: ready,
      cursor,
    };

    this.#startRecordingPass(1, null, effects);
    // Only a live agent can confirm which of its saved paths it still uses.
    if (origin.tag === "subagent") {
      this.#discoverCheckout(mounts, checkouts, 1, effects);
      return;
    }
    mounts.checkouts = this.#restoreCheckouts(id, checkouts, effects);
  }

  #restoreCheckouts(id: ThreadId, checkouts: Record<string, SavedCheckout>, effects: Effect[]) {
    return Object.fromEntries<CheckoutState>(
      Object.entries(checkouts).map(([directory, checkout]) => [
        directory,
        "detach" in checkout
          ? this.#startCheckoutDetach(id, directory, checkout.reference, 1, effects)
          : { tag: "waiting", reference: checkout.reference, attempt: 1 },
      ]),
    );
  }

  #enterJoined(recording: JoinedRecording, effects: Effect[]): void {
    const { producerId, threadId, url, cursor, owner } = recording;
    this.#state = {
      tag: "active",
      producerId,
      thread: {
        tag: "ready",
        threadId,
        recording: { tag: "idle" },
        url,
        watch: { tag: "idle" },
        upload: null,
        mounts: {
          tag: "thread",
          owner,
          state: { tag: "blocked" },
          checkouts: this.#restoreCheckouts(threadId, recording.checkouts, effects),
        },
      },
      cursor,
    };

    this.#startRecordingPass(1, null, effects);
    this.#startThreadMount(1, effects);
  }

  #pause(state: Extract<ThreadState, { tag: "active" }>, error: Failure | null): void {
    if (state.thread.tag === "ready" && state.thread.mounts.tag === "thread") {
      this.#state = {
        tag: "paused",
        mode: "joined",
        producerId: state.producerId,
        threadId: state.thread.threadId,
        url: state.thread.url,
        cursor: state.cursor,
        owner: state.thread.mounts.owner,
        checkouts: savedCheckouts(state.thread.mounts),
      };
      return;
    }

    const binding = bindingOf(state.thread);
    const shared = sharedRecordingOf(state);
    this.#state = {
      tag: "paused",
      mode: "shared",
      ...shared,
      origin: error !== null && binding.tag === "pending" && shared.origin.tag === "root" ? null : shared.origin,
      binding,
      error,
    };
  }

  #ensureThread(
    { producerId, origin, cursor, checkouts }: SharedRecording,
    binding: ThreadBinding,
    effects: Effect[],
    attempt = 1,
    lastError: Failure | null = null,
  ): void {
    const opId = this.#allocOp();
    this.#state = {
      tag: "active",
      producerId,
      thread: { tag: "creating", opId, attempt, origin, binding, lastError, checkouts },
      cursor,
    };

    effects.push({ tag: "create_thread", opId, producerId, origin, binding });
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
    const {
      watch,
      mounts: { checkouts },
    } = this.#state.thread;
    if (watch.tag !== "live" || watch.publication === null || watch.worktrees === null) return;

    for (const [directory, checkout] of Object.entries(checkouts)) {
      if (checkout.tag === "waiting") {
        this.#startCheckoutConnection({ directory, reference: checkout.reference }, checkout.attempt, effects, notices);
      }
    }
  }

  #deferOpeningCheckouts(effects: Effect[]): void {
    if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") return;

    const { checkouts } = this.#state.thread.mounts;
    for (const [directory, checkout] of Object.entries(checkouts)) {
      if (checkout.tag === "opening") {
        checkouts[directory] = { tag: "waiting", reference: checkout.reference, attempt: checkout.attempt };
        effects.push({ tag: "cancel", opId: checkout.opId });
      }
    }
  }

  #startCheckoutConnection(
    { directory, reference }: { directory: string; reference: WorktreeRef | null },
    attempt: number,
    effects: Effect[],
    notices: Notice[],
    ensureAttachment = false,
  ): void {
    if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") return;

    const { threadId, watch, mounts } = this.#state.thread;
    const { checkouts } = mounts;
    if (watch.tag !== "live" || watch.publication === null || watch.worktrees === null) {
      checkouts[directory] = { tag: "waiting", reference, attempt };
      return;
    }

    if (
      mounts.tag === "checkouts" &&
      mounts.origin.tag === "root" &&
      !matchesPublication(watch.publication, mounts.origin.publication)
    ) {
      checkouts[directory] = { tag: "blocked", reference };
      notices.push({
        tag: "checkout_failed",
        directory,
        error: {
          code: "checkout_audience",
          reason: "The thread's organization or visibility in Delta doesn't match the saved destination.",
        },
      });
      return;
    }

    const opId = this.#allocOp();
    checkouts[directory] = { tag: "opening", reference, opId, attempt };
    effects.push({
      tag: "connect_checkout",
      opId,
      threadId,
      organizationId: watch.publication.organizationId,
      worktrees: watch.worktrees,
      ensureAttachment,
      checkout: { directory, reference },
    });
  }

  #checkoutFailed(
    directory: string,
    checkout: CheckoutState,
    attempt: number,
    error: CommandError,
    effects: Effect[],
    notices: Notice[],
  ): void {
    if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") return;

    const { checkouts } = this.#state.thread.mounts;
    const { reference } = checkout;
    const detaching = referenceToDetach(checkout);
    if (error.code === "parent_files_off" && detaching === null && this.#state.thread.mounts.child?.tag === "located") {
      delete checkouts[directory];
      return;
    }
    if (error.retryable) {
      const opId = this.#allocOp();
      checkouts[directory] =
        detaching !== null
          ? { tag: "detach_backoff", reference: detaching, opId, attempt }
          : { tag: "backoff", reference, opId, attempt };
      effects.push({
        tag: "schedule_timer",
        opId,
        at: this.#clock.now() + backoffDelayMs(attempt),
        event: { tag: "retry_checkout", directory, opId },
      });
    } else {
      checkouts[directory] =
        detaching !== null ? { tag: "detach_blocked", reference: detaching } : { tag: "blocked", reference };
      notices.push({
        tag: detaching !== null ? "checkout_detach_failed" : "checkout_failed",
        directory,
        error: toFailure(error),
      });
    }
  }

  #startCheckoutDetach(
    threadId: ThreadId,
    directory: string,
    reference: WorktreeRef,
    attempt: number,
    effects: Effect[],
  ): CheckoutState {
    const opId = this.#allocOp();
    effects.push({ tag: "detach_checkout", opId, threadId, directory, reference });
    return { tag: "detaching", reference, attempt, opId };
  }

  #startThreadMount(attempt: number, effects: Effect[]): void {
    if (
      this.#state.tag !== "active" ||
      this.#state.thread.tag !== "ready" ||
      this.#state.thread.mounts.tag !== "thread"
    ) {
      return;
    }

    const opId = this.#allocOp();
    const { threadId, mounts } = this.#state.thread;
    mounts.state = { tag: "mounting", opId, attempt };
    effects.push({ tag: "mount_thread", opId, threadId, owner: mounts.owner });
  }

  #threadMountFailed(attempt: number, error: CommandError, effects: Effect[], notices: Notice[]): void {
    if (
      this.#state.tag !== "active" ||
      this.#state.thread.tag !== "ready" ||
      this.#state.thread.mounts.tag !== "thread"
    ) {
      return;
    }

    const { mounts } = this.#state.thread;
    if (error.retryable) {
      const opId = this.#allocOp();
      mounts.state = { tag: "backoff", opId, attempt };
      effects.push({
        tag: "schedule_timer",
        opId,
        at: this.#clock.now() + backoffDelayMs(attempt),
        event: { tag: "retry_thread_mount", opId },
      });
    } else {
      mounts.state = { tag: "blocked" };
      notices.push({ tag: "thread_mount_failed", error: toFailure(error) });
    }
  }

  #updateWatch(effects: Effect[]): void {
    if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") return;

    const thread = this.#state.thread;
    const { mounts, watch } = thread;
    // Connecting a checkout requires fresh publication and worktree metadata from the watch.
    const needed = this.#watchRequested || checkoutPending(mounts);
    if (needed && watch.tag === "idle") {
      this.#startWatch(1, effects);
    } else if (!needed && watch.tag !== "idle") {
      cancelWatch(watch, effects);
      thread.watch = { tag: "idle" };
    }
  }

  #startWatch(attempt: number, effects: Effect[]): void {
    if (this.#state.tag !== "active" || this.#state.thread.tag !== "ready") return;

    const opId = this.#allocOp();
    const { mounts } = this.#state.thread;
    let forkedFrom = null;
    if (mounts.tag === "checkouts") {
      const { origin } = mounts;
      if (origin.tag === "fork") {
        forkedFrom = origin.fork.parentThreadId;
      } else if (origin.tag === "subagent" && origin.fork) {
        forkedFrom = origin.parentThreadId;
      }
    }
    this.#state.thread.watch = { tag: "connecting", opId, attempt };
    effects.push({
      tag: "watch_thread",
      opId,
      threadId: this.#state.thread.threadId,
      producerId: this.#state.producerId,
      forkedFrom,
    });
  }

  #allocOp(): OpId {
    return opId(this.#nextOpId++);
  }
}

function matchesPublication(a: WatchedPublication | null, b: WatchedPublication | null): boolean {
  return a?.organizationId === b?.organizationId && a?.visibility === b?.visibility;
}

export function boundThreadId(state: SavedThreadState | undefined | null): ThreadId | null {
  return state?.mode === "joined" ? state.threadId : state?.binding.tag === "accepted" ? state.binding.threadId : null;
}

export function threadUrlOf(state: Readonly<ThreadState>): string | null {
  return threadConnectionOf(state)?.url ?? null;
}

export function threadConnectionOf(
  state: Readonly<ThreadState>,
): { mode: "shared" | "joined"; threadId: ThreadId; url: string | null } | null {
  if (state.tag === "choosing_destination") return threadConnectionOf(state.previous);
  if (state.tag === "unbound") return null;
  if (state.tag === "paused" && state.mode === "joined")
    return { mode: "joined", threadId: state.threadId, url: state.url };
  if (state.tag === "active" && state.thread.tag === "ready") {
    return {
      mode: state.thread.mounts.tag === "thread" ? "joined" : "shared",
      threadId: state.thread.threadId,
      url: state.thread.url,
    };
  }

  const binding = state.tag === "paused" ? state.binding : bindingOf(state.thread);
  return binding.tag === "accepted" ? { mode: "shared", threadId: binding.threadId, url: binding.url } : null;
}

const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

export function backoffDelayMs(attempt: number): number {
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

export function joinedCheckouts(mounts: ReadyMounts): readonly MountedCheckout[] {
  if (mounts.tag !== "thread" || mounts.state.tag !== "mounted") return [];
  // A remount can also report a temporary copy of an explicitly attached checkout.
  return mounts.state.worktrees.filter(
    (item) =>
      !Object.values(mounts.checkouts).some(
        (checkout) => checkout.reference !== null && matchesWorktreeRef(checkout.reference, item.reference),
      ),
  );
}

function checkoutPending({ child, checkouts }: ReadyMounts): boolean {
  return (
    child?.tag === "discovering" ||
    child?.tag === "backoff" ||
    Object.values(checkouts).some(({ tag }) => tag === "waiting" || tag === "opening" || tag === "backoff")
  );
}

export function pendingShutdown(state: Readonly<ThreadState>): "checkout" | "recording" | null {
  if (state.tag !== "active") return null;
  const { thread } = state;
  if (thread.tag !== "ready") return thread.origin.tag === "subagent" ? "checkout" : "recording";
  if (thread.mounts.child?.tag === "closed") return null;
  if (checkoutPending(thread.mounts)) return "checkout";
  return thread.recording.tag === "recording" ? "recording" : null;
}

function cancelCheckouts({ child, checkouts }: ReadyMounts, effects: Effect[]): void {
  if (child && "opId" in child) {
    effects.push({ tag: "cancel", opId: child.opId });
  }
  for (const checkout of Object.values(checkouts)) {
    if ("opId" in checkout) {
      effects.push({ tag: "cancel", opId: checkout.opId });
    }
  }
}

function cancelThreadMount(state: ThreadMountState, effects: Effect[]): void {
  if ("opId" in state) {
    effects.push({ tag: "cancel", opId: state.opId });
  }
}

function referenceToDetach(checkout: CheckoutState): WorktreeRef | null {
  return checkout.tag === "detaching" || checkout.tag === "detach_backoff" || checkout.tag === "detach_blocked"
    ? checkout.reference
    : null;
}

function savedCheckouts({ child, checkouts }: ReadyMounts): Record<string, SavedCheckout> {
  if (child && "previous" in child) return child.previous;
  return Object.fromEntries(
    Object.entries(checkouts).map(([directory, checkout]) => {
      const detaching = referenceToDetach(checkout);
      return [
        directory,
        detaching === null ? { reference: checkout.reference } : { reference: detaching, detach: true },
      ];
    }),
  );
}

function sharedRecordingOf({ producerId, cursor, thread }: Extract<ThreadState, { tag: "active" }>): SharedRecording {
  if (thread.tag === "ready") {
    if (thread.mounts.tag !== "checkouts") {
      throw new Error("expected shared checkouts on ready thread");
    }
    return {
      producerId,
      origin: thread.mounts.origin,
      cursor,
      checkouts: savedCheckouts(thread.mounts),
    };
  }
  return {
    producerId,
    origin: thread.origin,
    cursor,
    checkouts: thread.checkouts,
  };
}

function bindingOf(thread: ThreadConnectionState): ThreadBinding {
  return thread.tag === "ready" ? { tag: "accepted", threadId: thread.threadId, url: thread.url } : thread.binding;
}

export function parseSavedThreadState(value: unknown): Result<SavedThreadState, string> {
  if (!isRecord(value)) return err("expected an object");
  if (typeof value.tag !== "string") return err("missing string tag");
  if (value.tag !== "paused" && value.tag !== "active") return err(`unknown tag "${value.tag}"`);
  if (value.mode !== "shared" && value.mode !== "joined") return err("invalid mode");
  if (!isNonEmptyString(value.producerId)) return err("invalid producerId");

  const cursor = parseCursor(value.cursor);
  if (!cursor.ok) return cursor;

  const checkouts = parseCheckouts(value.checkouts);
  if (!checkouts.ok) return checkouts;

  if (value.mode === "joined") {
    if (!isNonEmptyString(value.threadId)) return err("invalid joined threadId");
    if (value.url !== null && !isNonEmptyString(value.url)) return err("invalid joined url");
    if (!isNonEmptyString(value.owner)) return err("invalid joined owner");

    return ok({
      tag: value.tag,
      mode: "joined",
      producerId: producerId(value.producerId),
      threadId: threadId(value.threadId),
      url: value.url,
      cursor: cursor.value,
      owner: value.owner,
      checkouts: checkouts.value,
    });
  }

  const binding = parseBinding(value.binding);
  if (!binding.ok) return binding;

  const parsedOrigin = value.origin === null ? ok(null) : parseOrigin(value.origin);
  if (!parsedOrigin.ok) return parsedOrigin;
  const origin = parsedOrigin.value;

  const session = {
    mode: "shared" as const,
    producerId: producerId(value.producerId),
    binding: binding.value,
    cursor: cursor.value,
    checkouts: checkouts.value,
  };
  if (value.tag === "paused") {
    if (binding.value.tag === "accepted" && origin === null) return err("missing accepted origin");
    let error: Failure | null = null;
    if (value.error !== null) {
      if (!isRecord(value.error)) return err("invalid paused.error");
      const { code, reason } = value.error;
      if ((code !== null && typeof code !== "string") || typeof reason !== "string") return err("invalid paused.error");
      error = { code, reason };
    }

    return ok({
      tag: "paused",
      ...session,
      origin,
      error,
    });
  }

  return origin === null ? err("missing active origin") : ok({ tag: "active", ...session, origin });
}

function parsePublication(value: unknown): Result<Publication, string> {
  if (!isRecord(value) || !isNonEmptyString(value.organizationId) || !isVisibility(value.visibility)) {
    return err("invalid publication");
  }
  const { organizationName } = value;
  if (organizationName !== null && !isNonEmptyString(organizationName)) {
    return err("invalid publication.organizationName");
  }
  return ok({ organizationId: value.organizationId, organizationName, visibility: value.visibility });
}

function parseOrigin(value: unknown): Result<ThreadOrigin, string> {
  if (!isRecord(value)) return err("invalid origin");

  if (value.tag === "subagent" && isNonEmptyString(value.parentThreadId) && isNonEmptyString(value.name)) {
    const origin = { tag: "subagent" as const, parentThreadId: threadId(value.parentThreadId), name: value.name };
    if (value.fork === null) return ok({ ...origin, fork: null });
    if (!isRecord(value.fork) || !isNonEmptyString(value.fork.copiedThrough)) return err("invalid subagent fork");
    const point = parseForkPoint(value.fork.point);
    if (!point.ok) return point;
    return ok({ ...origin, fork: { point: point.value, copiedThrough: entryId(value.fork.copiedThrough) } });
  }

  if (value.tag === "root") {
    const publication = parsePublication(value.publication);
    return publication.ok ? ok({ tag: "root", publication: publication.value }) : publication;
  }

  if (value.tag === "fork") {
    const { fork } = value;
    if (
      !isRecord(fork) ||
      !isNonEmptyString(fork.parentThreadId) ||
      typeof fork.withoutWorktrees !== "boolean" ||
      (fork.name !== null && !isNonEmptyString(fork.name))
    ) {
      return err("invalid fork origin");
    }
    const point = parseForkPoint(fork.point);
    if (!point.ok) return point;

    return ok({
      tag: "fork",
      fork: {
        parentThreadId: threadId(fork.parentThreadId),
        point: point.value,
        withoutWorktrees: fork.withoutWorktrees,
        name: fork.name,
      },
    });
  }

  return err("invalid origin");
}

function parseForkPoint(value: unknown): Result<ForkPoint, string> {
  if (!isRecord(value)) return err("invalid fork point");
  if (value.tag === "recorded" && isNonEmptyString(value.after) && isNonEmptyString(value.externalId)) {
    return ok({ tag: "recorded", after: value.after, externalId: producerId(value.externalId) });
  }
  if (value.tag === "watch_item" && isNonEmptyString(value.itemId)) {
    return ok({ tag: "watch_item", itemId: value.itemId });
  }
  return err("invalid fork point");
}

function parseCheckouts(saved: unknown): Result<Record<string, SavedCheckout>, string> {
  if (!isRecord(saved)) return err("invalid checkouts");

  const bindings: [string, SavedCheckout][] = [];
  for (const [directory, value] of Object.entries(saved)) {
    if (
      !isNonEmptyString(directory) ||
      !isRecord(value) ||
      (value.reference !== null && !isNonEmptyString(value.reference))
    ) {
      return err(`invalid checkout "${directory}"`);
    }

    const reference = value.reference === null ? null : worktreeRef(value.reference);
    if (value.detach === undefined) {
      bindings.push([directory, { reference }]);
    } else if (value.detach === true && reference !== null) {
      bindings.push([directory, { reference, detach: true }]);
    } else {
      return err(`invalid detach intent for "${directory}"`);
    }
  }
  return ok(Object.fromEntries(bindings));
}

function parseBinding(binding: unknown): Result<ThreadBinding, string> {
  if (!isRecord(binding)) return err("invalid thread binding");

  if (
    binding.tag === "accepted" &&
    isNonEmptyString(binding.threadId) &&
    (binding.url === null || isNonEmptyString(binding.url))
  ) {
    return ok({ tag: "accepted", threadId: threadId(binding.threadId), url: binding.url });
  }

  if (binding.tag === "pending" && (binding.threadId === null || isNonEmptyString(binding.threadId))) {
    return ok({ tag: "pending", threadId: binding.threadId === null ? null : threadId(binding.threadId) });
  }

  return err("invalid thread binding");
}

function parseCursor(value: unknown): Result<RecordingCursor, string> {
  if (!isRecord(value) || !isPositiveSafeInt(value.sequence)) return err("invalid cursor.sequence");
  const { entryId, sequence, turn } = value;
  // Backfill can consume a local turn marker before sending the first record.
  if (entryId === null ? sequence !== 1 : !isNonEmptyString(entryId)) return err("invalid cursor.entryId");
  if (turn === undefined) return ok({ entryId: entryId as string | null, sequence });
  if (!isRecord(turn) || !isNonEmptyString(turn.id) || !isPositiveSafeInt(turn.sequence) || turn.sequence > sequence)
    return err("invalid cursor.turn");

  return ok({ entryId: entryId as string | null, sequence, turn: { id: turn.id, sequence: turn.sequence } });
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
