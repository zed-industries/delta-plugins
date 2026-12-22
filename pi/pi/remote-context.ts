import { calculateContextTokens, estimateTokens } from "@earendil-works/pi-coding-agent";
import type { ContextWithSystemEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { handoff } from "../../core/handoff.ts";
import type { HandoffItem } from "../../core/handoff.ts";
import { isRecord } from "../../core/json.ts";
import { hasRetrievalContext } from "./context.ts";
import { REMOTE_MESSAGE_TYPE, watchItemId } from "./remote.ts";
import { notify } from "./ui.ts";

export function registerRemoteContext(
  pi: ExtensionAPI,
  connection: () => { threadId: string; url: string | null } | null | undefined,
): void {
  // Pi reconstructs the original transcript on every request. Remember even unchanged
  // rows so retries and tool continuations cannot rebudget a previously sent prefix.
  const sent = new Map<string, string | null>();
  pi.on("session_start", () => sent.clear());

  pi.on("context_with_system", ({ messages }, ctx) => {
    const window = ctx.model?.contextWindow;
    if (!messages.some(isRemote)) return;

    const current = connection();
    const linkedThread = current?.url && hasRetrievalContext(messages, current.url) ? current.threadId : undefined;
    const result: Message[] = [];
    let start = 0;
    let used = 0;
    const summary = messages.find((message) => message.role === "compactionSummary");
    // Replay saved requests separately on resume. A later prompt must never
    // consume the budget of an earlier request, including within a tool loop.
    for (const [index, message] of messages.entries()) {
      if (message.role !== "assistant") continue;
      const batch = messages.slice(start, index);
      const projected = project(batch, budget(window) - used, sent, linkedThread);
      for (const item of projected.messages) {
        result.push(item);
      }
      result.push(message);
      start = index + 1;
      // Pi retains a tail whose reported usage still includes the pre-compaction history.
      const stale = summary && message.timestamp <= summary.timestamp;
      const tokens =
        !stale && message.stopReason !== "error" && message.stopReason !== "aborted" && message.usage
          ? calculateContextTokens(message.usage)
          : 0;
      used = tokens || used + totalCost(projected.messages) + cost(message);
    }

    const pending = project(messages.slice(start), budget(window) - used, sent, linkedThread);
    if (pending.shortened) {
      notify("Trimmed remote history for the model.", "info", ctx);
    }
    return { messages: result.concat(pending.messages) };
  });

  // Pi's summarizer bypasses the context hook. Its two requests have independent
  // budgets and must not change what the chat model saw in the retained tail.
  pi.on("session_before_compact", ({ preparation, customInstructions }, ctx) => {
    const window = ctx.model?.contextWindow;
    const available = budget(window) - Math.ceil((customInstructions?.length ?? 0) / 4);
    preparation.messagesToSummarize = project(
      preparation.messagesToSummarize,
      available - Math.ceil((preparation.previousSummary?.length ?? 0) / 4),
    ).messages;
    preparation.turnPrefixMessages = project(preparation.turnPrefixMessages, available).messages;
  });
}

type Message = ContextWithSystemEvent["messages"][number];
type Remote = Extract<Message, { role: "custom" }> & {
  content: string;
  details: {
    key: string;
    threadId: string;
    turnId?: unknown;
    deliveredWith?: unknown;
    display?: { output?: unknown; style?: unknown };
  };
};

function isRemote(message: Message): message is Remote {
  return (
    message.role === "custom" &&
    message.customType === REMOTE_MESSAGE_TYPE &&
    typeof message.content === "string" &&
    isRecord(message.details) &&
    typeof message.details.key === "string" &&
    typeof message.details.threadId === "string"
  );
}

function identity(message: Remote): string {
  return `${message.details.threadId}:${message.timestamp}:${message.details.key}`;
}

function budget(window: number | undefined): number {
  // Leave headroom for the response and Pi's approximate character-based estimates.
  return window ? Math.floor(window * 0.75) : Infinity;
}

function cost(message: Message): number {
  return estimateTokens(message) + 8;
}

function totalCost(messages: Message[]): number {
  return messages.reduce((total, message) => total + cost(message), 0);
}

function project(
  messages: Message[],
  available: number,
  sent = new Map<string, string | null>(),
  linkedThread?: string,
) {
  const pending = messages.filter(isRemote).filter((message) => !sent.has(identity(message)));
  let shortened = false;
  if (pending.length) {
    const hint = "[Delta] Activity shortened.";
    for (const message of messages) {
      if (!isRemote(message)) {
        available -= cost(message);
      } else {
        const content = sent.get(identity(message));
        if (content != null) {
          available -= cost({ ...message, content });
        }
      }
    }
    const projection = handoff(pending.map(handoffItem), available * 4, hint, linkedThread);
    shortened = projection.shortened;
    for (const [index, message] of pending.entries()) {
      sent.set(identity(message), projection.content[index] ?? null);
    }
  }
  const result = messages.flatMap((message): Message[] => {
    if (!isRemote(message)) return [message];
    const content = sent.get(identity(message));
    if (content == null) return [];
    return [content === message.content ? message : { ...message, content }];
  });
  return { messages: result, shortened };
}

function handoffItem({ content: text, details }: Remote): HandoffItem {
  const turnId = typeof details.turnId === "string" ? details.turnId : undefined;
  if (details.display?.style === "thinking") return { tag: "thinking", text };
  const id = typeof details.deliveredWith === "string" ? details.deliveredWith : watchItemId(details.key);
  const source =
    id && /^[\w-]+(?::after)?(?:#\d+)?$/.test(id) && /^[\w-]+$/.test(details.threadId)
      ? { threadId: details.threadId, itemId: id }
      : undefined;
  if (details.display?.style === "user") return { tag: "user", text, turnId: details.key, source };
  if (typeof details.deliveredWith === "string")
    return { tag: "user", text, turnId: `message:${details.deliveredWith}`, source };
  const output = details.display?.output;
  if (output) return { tag: "tool", text, turnId, source, truncated: isRecord(output) && output.truncated === true };
  if (details.key.startsWith("message:")) return { tag: "assistant", text, turnId, source };
  return { tag: "received", text, source };
}
