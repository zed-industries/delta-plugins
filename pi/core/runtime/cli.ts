import { threadId } from "../ids.ts";
import type { ProducerId, ThreadId } from "../ids.ts";
import type { CommandError, Result } from "../session.ts";

export type ProducerSource = "pi" | "claude-code";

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

export type RunProcess = (argv: string[], options: RunProcessOptions) => Promise<ProcessOutput>;

export type DeltaCliOptions = {
  source: ProducerSource;
  runProcess: RunProcess;
  executable?: string;
};

export type DeltaCli = {
  createThread(producer: ProducerId, signal?: AbortSignal): Promise<Result<ThreadId, CommandError>>;
  appendMessage(
    thread: ThreadId,
    producer: ProducerId,
    sequence: number,
    message: RecordedMessage,
    signal: AbortSignal,
  ): Promise<Result<void, CommandError>>;
};

export type RecordedMessage = { id: string; role: "user" | "assistant"; text: string };

export function createDeltaCli(options: DeltaCliOptions): DeltaCli {
  const executable = options.executable ?? "delta";

  return {
    async createThread(producer, signal) {
      // `delta thread create` rejects `--visibility` without `--organization`, so publication stays
      // separate until org policy and `thread share` are added to Session.
      const argv = [executable, "--json", "thread", "create", "--source", options.source, "--external-id", producer];

      const output = await options.runProcess(argv, {
        env: { DELTA_CLI_INTEGRATION: options.source },
        timeoutMs: COMMAND_TIMEOUT_MS,
        signal,
      });

      return parseOutput(output, (value) =>
        value.operation === "created" && typeof value.thread_id === "string" && value.thread_id.length > 0
          ? { ok: true, value: threadId(value.thread_id) }
          : null,
      );
    },

    async appendMessage(thread, producer, sequence, message, signal) {
      const argv = [
        executable,
        "--json",
        "thread",
        "append",
        thread,
        "--source",
        options.source,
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

      const output = await options.runProcess(argv, {
        env: { DELTA_CLI_INTEGRATION: options.source },
        timeoutMs: COMMAND_TIMEOUT_MS,
        signal,
        stdin,
      });

      return parseOutput(output, (value) =>
        value.operation === "appended" &&
        value.thread_id === thread &&
        value.sequence === sequence &&
        typeof value.next_sequence === "number" &&
        Number.isSafeInteger(value.next_sequence) &&
        value.next_sequence > sequence &&
        (value.disposition === "recorded" || value.disposition === "duplicate")
          ? { ok: true, value: undefined }
          : null,
      );
    },
  };
}

const COMMAND_TIMEOUT_MS = 30_000;

function parseOutput<T>(
  output: ProcessOutput,
  receipt: (value: Record<string, unknown>) => Result<T, never> | null,
): Result<T, CommandError> {
  switch (output.tag) {
    case "not_found":
      return { ok: false, error: { retryable: false, reason: "Delta CLI not found on PATH" } };

    case "aborted":
      return { ok: false, error: { retryable: true, reason: "cancelled" } };

    case "failed":
      return { ok: false, error: { retryable: true, reason: output.reason } };

    case "exited": {
      const parsed = tryParseJson(output.stdout.trim());

      if (isRecord(parsed) && isRecord(parsed.error)) {
        const retryable = parsed.error.retryable === true;
        const message = typeof parsed.error.message === "string" ? parsed.error.message : "Delta CLI error";
        const code = typeof parsed.error.code === "string" ? parsed.error.code : null;
        const reason = code !== null ? `${code}: ${message}` : message;

        return { ok: false, error: { retryable, reason } };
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
      return { ok: false, error: { retryable: true, reason: detail } };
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
