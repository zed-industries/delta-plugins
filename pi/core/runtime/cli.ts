import { threadId } from "../ids.ts";
import type { ProducerId, ThreadId } from "../ids.ts";
import { isNonEmptyString, isPositiveSafeInt, isRecord } from "../json.ts";
import type { CommandError, Publication, Result } from "../session.ts";

// TODO: Check delta thread contract version and add thread watch, unified thread mount, worktree attach, share/unshare, invite, and CLI install/update methods.
export class DeltaCli {
  #source: ProducerSource;
  #runProcess: RunProcess;
  #executable: string;

  constructor(options: DeltaCliOptions) {
    this.#source = options.source;
    this.#runProcess = options.runProcess;
    this.#executable = options.executable ?? "delta";
  }

  async listOrganizations(): Promise<Result<Organization[], CommandError>> {
    return parseOutput(await this.#run(["org", "list"]), (value) => {
      const organizations: unknown = value.organizations;
      if (!Array.isArray(organizations) || !organizations.every(isOrganization)) return null;
      return { ok: true, value: organizations };
    });
  }

  async createThread(
    producer: ProducerId,
    publication: Publication,
    { signal, checkAudience }: { signal: AbortSignal; checkAudience: boolean },
  ): Promise<Result<ThreadId, CommandError>> {
    const output = await this.#run(
      [
        "thread",
        "create",
        "--source",
        this.#source,
        "--external-id",
        producer,
        "--organization",
        publication.organizationId,
        "--visibility",
        publication.visibility,
      ],
      signal,
    );

    const created = parseOutput(output, (value) =>
      value.operation === "created" && isNonEmptyString(value.thread_id) && typeof value.created === "boolean"
        ? { ok: true, value: { id: threadId(value.thread_id), created: value.created } }
        : null,
    );
    if (!created.ok) return created;

    const { id } = created.value;
    if (checkAudience && !created.value.created) {
      // Create does not change the audience of an already published thread.
      const status = parseOutput(
        await this.#run(["thread", "status", id, "--source", this.#source, "--external-id", producer], signal),
        (value) => (value.thread_id === id ? { ok: true, value } : null),
      );
      if (!status.ok) return status;

      const { upload, url, visibility } = status.value;
      if (
        !isRecord(upload) ||
        upload.organization_id !== publication.organizationId ||
        (typeof url === "string" && visibility !== publication.visibility)
      ) {
        return {
          ok: false,
          error: {
            code: "audience_conflict",
            retryable: false,
            reason: "the existing Delta thread has a different destination or audience",
          },
        };
      }
    }

    return { ok: true, value: id };
  }

  async getThreadUrl(
    thread: ThreadId,
    producer: ProducerId,
    signal: AbortSignal,
  ): Promise<Result<string | null, CommandError>> {
    const output = await this.#run(
      ["thread", "status", thread, "--source", this.#source, "--external-id", producer],
      signal,
    );
    return parseOutput(output, (value) =>
      value.thread_id === thread ? { ok: true, value: isNonEmptyString(value.url) ? value.url : null } : null,
    );
  }

  // TODO: Batch multiple records per delta thread append call.
  // TODO: Support tool calls, tool results, thinking, attachments, turn signals, and compactions in delta thread append.
  async appendMessage(
    thread: ThreadId,
    producer: ProducerId,
    sequence: number,
    message: RecordedMessage,
    signal: AbortSignal,
  ): Promise<Result<void, CommandError>> {
    const argv = [
      "thread",
      "append",
      thread,
      "--source",
      this.#source,
      "--external-id",
      producer,
      "--acknowledge",
      "local",
    ];
    const stdin =
      JSON.stringify({
        schemaVersion: 1,
        sequence,
        update: {
          sessionUpdate: message.role === "user" ? "user_message" : "agent_message",
          messageId: message.id,
          content: [{ type: "text", text: message.text }],
        },
      }) + "\n";

    const output = await this.#run(argv, signal, stdin);

    return parseOutput(output, (value) =>
      value.operation === "appended" &&
      value.thread_id === thread &&
      value.sequence === sequence &&
      isPositiveSafeInt(value.next_sequence) &&
      value.next_sequence > sequence &&
      (value.disposition === "recorded" || value.disposition === "duplicate")
        ? { ok: true, value: undefined }
        : null,
    );
  }

  #run(args: string[], signal?: AbortSignal, stdin?: string): Promise<ProcessOutput> {
    return this.#runProcess([this.#executable, "--json", ...args], {
      env: { DELTA_CLI_INTEGRATION: this.#source },
      timeoutMs: COMMAND_TIMEOUT_MS,
      signal,
      stdin,
    });
  }
}

export type DeltaCliOptions = {
  source: ProducerSource;
  runProcess: RunProcess;
  executable?: string;
};

export type ProducerSource = "pi" | "claude-code";
export type RunProcess = (argv: string[], options: RunProcessOptions) => Promise<ProcessOutput>;

export type RunProcessOptions = {
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  stdin?: string;
};

export type ProcessOutput =
  | { tag: "exited"; exitCode: number | null; stdout: string; stderr: string }
  | { tag: "not_found" }
  | { tag: "aborted" }
  | { tag: "failed"; reason: string };

export type RecordedMessage = { id: string; role: "user" | "assistant"; text: string };
export type Organization = { id: string; name: string; current: boolean };

const COMMAND_TIMEOUT_MS = 30_000;

function parseOutput<T>(
  output: ProcessOutput,
  receipt: (value: Record<string, unknown>) => Result<T, never> | null,
): Result<T, CommandError> {
  switch (output.tag) {
    case "not_found":
      return { ok: false, error: { code: "cli_not_found", retryable: false, reason: "Delta CLI not found on PATH" } };

    case "aborted":
      return { ok: false, error: { code: "aborted", retryable: true, reason: "cancelled" } };

    case "failed":
      return { ok: false, error: { code: null, retryable: true, reason: output.reason } };

    case "exited": {
      const parsed = tryParseJson(output.stdout.trim());

      if (isRecord(parsed) && isRecord(parsed.error)) {
        const retryable = parsed.error.retryable === true;
        const message = typeof parsed.error.message === "string" ? parsed.error.message : "Delta CLI error";
        const code = typeof parsed.error.code === "string" ? parsed.error.code : null;

        return { ok: false, error: { code, retryable, reason: message } };
      }

      if (output.exitCode === 0 && isRecord(parsed)) {
        const result = receipt(parsed);
        if (result !== null) return result;
      }

      const detail =
        output.stderr.trim() ||
        (output.exitCode === 0
          ? "invalid Delta CLI acknowledgment"
          : `delta exited with code ${output.exitCode ?? "unknown"}`);
      return { ok: false, error: { code: null, retryable: true, reason: detail } };
    }
  }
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
