import type {
  BeforeAgentStartEvent,
  ContextWithSystemEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { threadConnectionOf } from "../../core/thread.ts";
import type { ThreadState } from "../../core/thread.ts";

const CONNECTION =
  "This Pi session has been connected to a Delta thread through the @zed-industries/delta-pi extension.";
const RETRIEVAL =
  "Recover shortened activity with `delta thread show URL --format messages --from-item ID` using the thread URL and the First or Resumes ID. Replace `--from-item ID` with `--messages FIRST-LAST` for up to 20 numbered messages. Verify omitted tool output before relying on it.";
const DESCRIPTION = `Delta lets people and coding agents collaborate on conversations and Git working copies. It records code edits alongside conversations to power Agent Blame, which traces code back to the discussions and tool calls that produced it.

Messages prefixed with [Delta] include extension notices and activity from the thread, such as other participants' messages, comments, tool results, and edits.

${RETRIEVAL}`;

export type PromptHistory = {
  leaf?: SessionEntry;
  fresh: boolean;
  section: string | null;
  // undefined: no fallback; null: description delivered before a URL was available.
  announced?: string | null;
};

export function prepareDeltaContext(
  pi: Pick<ExtensionAPI, "sendMessage">,
  ctx: Pick<ExtensionContext, "sessionManager" | "model">,
  options: Pick<BeforeAgentStartEvent["systemPromptOptions"], "customPrompt" | "forceSystemPrompt" | "sections">,
  state: Readonly<ThreadState> | null,
  previous?: PromptHistory,
): PromptHistory | undefined {
  // A historical leaf can inherit a section, but must not get a new notice.
  const connection = state && threadConnectionOf(state);
  if (state && !connection) return;

  const history = promptHistory(ctx.sessionManager, previous);
  const { fresh, section, announced } = history;
  const custom = options.customPrompt !== undefined || options.forceSystemPrompt !== undefined;

  // Omitting an existing section tells Pi to remove it. Keep it verbatim
  // across model changes, even when a late link must go in a message.
  if (!custom && section) {
    options.sections.delta = section;
  }
  if (!connection) return history;

  const link = connection.url;
  const url = link && /^https?:\/\/[^\s<>]+$/.test(link) ? link : null;
  const description = `${CONNECTION}\n\n${url ? `Thread: ${url}\n\n` : ""}${DESCRIPTION}`;
  const compat = ctx.model?.compat;
  const incremental =
    compat && "supportsMidConvoSystemMessages" in compat && compat.supportsMidConvoSystemMessages === true;
  if (!custom && (fresh || (incremental && announced === undefined))) {
    if (!section || url) {
      options.sections.delta = description;
    }
    return history;
  }

  const needsDescription = !custom && !section && announced === undefined;
  const needsLink = url && url !== announced && !section?.includes(`Thread: ${url}\n`);
  if (!needsDescription && !needsLink) return history;
  const action = connection.mode === "joined" ? "joined" : "is now connected to";
  const text = needsDescription ? description : `This Pi session ${action} the Delta thread: ${url}`;
  // During before_agent_start Pi flushes these messages before the user's
  // prompt. Returning a message from the hook would put it after the prompt.
  pi.sendMessage(
    {
      customType: "delta-connected",
      content: `[Delta] ${text}`,
      display: false,
      details: url,
    },
    { triggerTurn: false },
  );
  return history;
}

// A late link can arrive separately from the instructions. Neither is guaranteed
// to survive compaction or a custom system prompt.
export function hasRetrievalContext(messages: ContextWithSystemEvent["messages"], url: string): boolean {
  let instructions = false;
  let linked = false;
  for (const message of messages) {
    let text;
    if (message.role === "system") {
      text = message.sections?.delta;
    } else if (message.role === "custom" && message.customType === "delta-connected") {
      text = message.content;
      linked ||= message.details === url;
    }
    if (typeof text !== "string") continue;
    instructions ||= text.includes(RETRIEVAL);
    linked ||= text.includes(`Thread: ${url}\n`);
    if (instructions && linked) return true;
  }
  return false;
}

// Walk only the new entries on this branch. A compaction snapshots the
// system sections but can discard any previously delivered custom messages.
function promptHistory(manager: ExtensionContext["sessionManager"], previous?: PromptHistory): PromptHistory {
  const leaf = manager.getLeafEntry();
  let fresh = true;
  let section: string | null | undefined;
  let announced: string | null | undefined;
  const seen = new Set<string>();
  for (let entry = leaf; entry; entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined) {
    if (seen.has(entry.id)) break;
    seen.add(entry.id);
    if (entry === previous?.leaf) {
      return {
        leaf,
        fresh: fresh && previous.fresh,
        section: section === undefined ? previous.section : section,
        announced: announced === undefined ? previous.announced : announced,
      };
    }
    if (entry.type === "compaction") {
      if (section === undefined) {
        section = sectionBody(entry.systemMessage?.sections?.delta);
      }
      break;
    }
    if (entry.type === "message") {
      if (entry.message.role === "assistant" || entry.message.role === "user") {
        fresh = false;
      } else if (
        entry.message.role === "system" &&
        section === undefined &&
        entry.message.sections?.delta !== undefined
      ) {
        section = sectionBody(entry.message.sections.delta);
      }
    } else if (announced === undefined && entry.type === "custom_message" && entry.customType === "delta-connected") {
      announced = typeof entry.details === "string" ? entry.details : null;
    }
  }
  return { leaf, fresh, section: section ?? null, announced };
}

function sectionBody(section: string | null | undefined): string | null {
  return typeof section === "string" ? (/^<delta>\n([\s\S]+)\n<\/delta>$/.exec(section)?.[1] ?? null) : null;
}
