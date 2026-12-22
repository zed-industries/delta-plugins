import { stripVTControlCharacters } from "node:util";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ThreadId, WorktreeRef } from "../../core/ids.ts";
import { isNonEmptyString, isRecord } from "../../core/json.ts";
import type { LandMetadataField } from "../../core/land-result.ts";
import { OVERSIZED_TRUNCATION_NOTICE } from "../../core/thread.ts";
import type { RemoteMessage, RemoteOutputBlock } from "../../core/thread.ts";

export const REMOTE_MESSAGE_TYPE = "delta-remote-message";

export function remoteSessionMessage(
  message: RemoteMessage,
  threadId: ThreadId,
  session: { getBranch(): SessionEntry[] },
  idle: boolean,
) {
  const context =
    message.tag === "comment" && message.chain !== null && message.chain !== message.id
      ? { branch: session.getBranch(), idle }
      : undefined;
  const entry = remoteMessageEntry(message, context);
  const turnId = message.tag === "message" || message.tag === "tool_output" ? message.turnId : undefined;
  const deliveredWith = message.tag === "comment" ? message.deliveredWith : undefined;
  return { ...entry, details: { ...entry.details, threadId, turnId, deliveredWith } };
}

export type RemoteDisplay = {
  author: string;
  person: string;
  action: string;
  quote: string | null;
  text: string;
  style?: "user" | "thinking" | "completion";
  output?: { failed: boolean; blocks: readonly RemoteOutputBlock[]; truncated?: true };
  externalEdits?: { blocks: readonly ExternalEditBlock[]; warning: string };
  landMetadata?: readonly LandMetadataField[];
  file?: { path: string; worktree: WorktreeRef | null; range: string };
  indent?: boolean;
};

export function remoteMessageEntry(
  message: RemoteMessage,
  context?: { branch: readonly SessionEntry[]; idle: boolean },
): {
  customType: typeof REMOTE_MESSAGE_TYPE;
  content: string;
  display: boolean;
  details: { key: string; display?: RemoteDisplay };
} {
  const key = remoteDeliveryKey(message);
  if (message.tag === "recovery_fork") {
    const text = stripVTControlCharacters(message.text);
    return {
      customType: REMOTE_MESSAGE_TYPE,
      content: `[Delta] ${text}`,
      display: true,
      details: { key },
    };
  }

  const name = oneLine(message.author.name ?? "");
  const person = message.author.userId ?? `name:${name}`;
  if (message.tag === "land_result") {
    const text = stripVTControlCharacters(message.text);
    return {
      customType: REMOTE_MESSAGE_TYPE,
      content: `[Delta] Landing result${name ? ` (${name})` : ""}\n\n${text}`,
      display: true,
      details: {
        key,
        display: {
          author: name || "Delta",
          person,
          action: "Landing result",
          quote: null,
          text,
          landMetadata: message.metadata,
        },
      },
    };
  }

  if (message.tag === "tool_output" || message.tag === "transcript_item") {
    let label: string;
    let text: string;
    const display: RemoteDisplay = { author: name || "Delta", person, action: "", quote: null, text: "" };
    if (message.tag === "tool_output") {
      const category = message.kind === "tool_call" ? "Tool" : "Shell";
      const title = oneLine(message.title);
      const status = oneLine(message.status).replaceAll("_", " ");
      const failed = status === "failed" || status === "cancelled";
      const blocks = message.blocks.map((block) => ({ ...block, text: stripVTControlCharacters(block.text) }));
      label = `${category}${title ? `: ${title}` : ""}${status ? ` (${status})` : ""}`;
      text = blocks.map((block) => block.text).join("\n\n");
      display.action = `${title || category}${failed ? ` (${status})` : ""}`;
      display.output = { failed, blocks, truncated: message.truncated };
    } else {
      label = oneLine(message.label);
      text = stripVTControlCharacters(message.text);
      display.action = label;
      display.text = text;
      switch (message.kind) {
        case "agent_note": {
          const header = /^([^\n]*)\n<(agent-message|session-message|subagent-completion)(?: [^>\n]*)?>\n/.exec(text);
          if (!header) break;

          const [prefix, title, tag] = header;
          if (tag === "subagent-completion") {
            display.style = "completion";
            display.action = oneLine(title || label);
          }

          // Delta appends model-only notes after the closing tag. Long responses may be cut off before it.
          const body = text.slice(prefix.length).split(`\n</${tag}>`, 1)[0]!;
          display.text = unescapeXml(stripPartialTag(body));
          break;
        }

        case "external_edits": {
          const header = /^External changes:([^\n]*)\n+(?=<external-edits worktree=")/.exec(text);
          if (!header) break;

          display.action = oneLine(header[1]!);
          display.text = "";
          display.externalEdits = externalEdits(text.slice(header[0].length), message.omittedViewOnlyChanges);
          break;
        }

        case "thinking":
          display.style = "thinking";
          break;
      }
    }
    return {
      customType: REMOTE_MESSAGE_TYPE,
      content: `[Delta] ${label}${name ? ` (${name})` : ""}${text ? `\n\n${text}` : ""}`,
      display: true,
      details: { key, display },
    };
  }

  const text = stripVTControlCharacters(message.text);
  const author = name || (message.agent ? "Delta agent" : "Someone in Delta");
  const target = message.tag === "comment" ? message.target : null;
  const path = target?.kind === "file" ? oneLine(target.path) : null;
  const quote = message.tag === "comment" && message.quote !== null ? stripVTControlCharacters(message.quote) : null;
  let heading = "wrote";
  let action = message.agent ? "(agent)" : "(person)";
  let file: RemoteDisplay["file"];
  let indent = false;
  if (message.tag === "comment") {
    const chain = message.chain !== message.id ? message.chain : null;
    if (chain !== null || message.agent) {
      heading = message.agent ? "replied to a comment" : "commented";
      const verb = message.agent ? "(agent) replied" : "replied";
      const preceding = context?.branch.at(-1);
      indent =
        context?.idle === true &&
        message.afterId !== null &&
        remoteMessageKey(preceding) === `comment:${message.afterId}`;
      const root =
        chain !== null && !indent
          ? context?.branch.findLast((entry) => remoteMessageKey(entry) === `comment:${chain}`)
          : undefined;
      const display = root?.type === "custom_message" && isRecord(root.details) ? root.details.display : null;
      if (isRecord(display) && typeof display.author === "string" && typeof display.text === "string") {
        const excerpt = Array.from(oneLine(display.text));
        const preview = excerpt.length <= 48 ? excerpt.join("") : `${excerpt.slice(0, 47).join("")}…`;
        action = `${verb} to ${oneLine(display.author)}: “${preview}”`;
      } else {
        action = indent ? verb : `${verb} to a comment`;
      }
    } else {
      heading = path === null ? "commented" : `commented on ${path}`;
      if (target?.kind === "file") {
        const lines = target.lines.map(({ first, last }) => (first === last ? `${first}` : `${first}–${last}`));
        action = "commented on";
        file = { path: target.path, worktree: target.worktree, range: lines.length ? `:${lines.join(", ")}` : "" };
      } else {
        action = target?.kind === "transcript" ? "commented on a message" : heading;
      }
    }
  }

  const quoted =
    quote === null
      ? ""
      : `${quote
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n")}\n\n`;
  return {
    customType: REMOTE_MESSAGE_TYPE,
    content: `[Delta] ${author}${message.agent && name ? " (agent)" : ""} ${heading}:\n\n${quoted}${text}`,
    display: true,
    details: {
      key,
      display: {
        author,
        person,
        action,
        quote,
        text,
        file,
        indent,
        style: message.tag === "message" && !message.agent ? "user" : undefined,
      },
    },
  };
}

export function unescapeXml(text: string): string {
  const escapes: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => escapes[name]!);
}

function stripPartialTag(text: string): string {
  if (!text.endsWith(OVERSIZED_TRUNCATION_NOTICE)) return text;

  const prefix = text.slice(0, -OVERSIZED_TRUNCATION_NOTICE.length);
  return prefix.replace(/\n<[^>\n]*$/, "") + OVERSIZED_TRUNCATION_NOTICE;
}

const editKinds = [
  "worktree",
  "git",
  "sparse",
  "skipped",
  "created",
  "deleted",
  "renamed",
  "edited",
  "not-recorded-view-only",
  "diff",
  "text",
] as const;
type ExternalEditBlock = { tag: (typeof editKinds)[number]; text: string };

export function readEditBlocks(value: unknown): ExternalEditBlock[] {
  if (!Array.isArray(value)) return [];
  return (value as unknown[]).filter(
    (block): block is ExternalEditBlock =>
      isRecord(block) && typeof block.text === "string" && editKinds.some((kind) => kind === block.tag),
  );
}

// Only the framing lines are XML. Paths and unified diffs inside sections are literal text.
function externalEdits(text: string, omittedViewOnlyChanges = false): NonNullable<RemoteDisplay["externalEdits"]> {
  const blocks: ExternalEditBlock[] = [];
  const warnings: string[] = [];
  const truncated = text.endsWith(OVERSIZED_TRUNCATION_NOTICE);
  const lines = stripPartialTag(text).split("\n");
  if (truncated) {
    lines.pop();
  }
  let worktree = "";
  let worktrees = 0;
  let namedInSummary = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line || line === "</external-edits>") continue;

    const tag = /^<([\w-]+)(?: [^>]*)?\/?>$/.exec(line)?.[1];
    const attributes = new Map<string, string>();
    for (const [, key, value] of line.matchAll(/ ([\w-]+)="([^"]*)"/g)) {
      attributes.set(key!, unescapeXml(value!));
    }
    switch (tag) {
      case "external-edits":
        worktrees++;
        worktree = attributes.get("worktree") ?? "";
        blocks.push({ tag: "worktree", text: worktree });
        break;

      case "git-head-moved": {
        namedInSummary = true;
        const revisions = ["from", "to"].map((side) => {
          const branch = attributes.get(`${side}-branch`);
          const commit = attributes.get(`${side}-commit`)?.slice(0, 7);
          return [branch, commit].filter(Boolean).join(" ") || "unknown";
        });
        const counts = ["edited", "created", "deleted", "renamed"].flatMap((kind) =>
          attributes.has(kind) ? [`${attributes.get(kind)} ${kind}`] : [],
        );
        blocks.push({
          tag: "git",
          text: revisions.join(" → ") + (counts.length ? ` (${counts.join(", ")})` : ""),
        });
        break;
      }

      case "sparse-checkout-changed":
        namedInSummary = true;
        blocks.push({
          tag: "sparse",
          text: `${attributes.get("from")} → ${attributes.get("to")}`,
        });
        break;

      case "skipped-untracked-directory":
        blocks.push({ tag: "skipped", text: attributes.get("path") ?? "" });
        break;

      case "created":
      case "deleted":
      case "renamed":
      case "edited":
      case "not-recorded-view-only": {
        const file = attributes.get("file");
        if (file && line.endsWith("/>")) {
          const count = attributes.get("hunks");
          blocks.push({
            tag: "edited",
            text: `${file} (${count} ${count === "1" ? "hunk" : "hunks"})`,
          });
          break;
        }

        const start = i + 1;
        const end = lines.indexOf(`</${tag}>`, start);
        i = end === -1 ? lines.length : end;
        const body = lines.slice(start, i);
        if (tag === "not-recorded-view-only") {
          const viewer = attributes.get("viewer");
          warnings.push(
            `Delta couldn't record changes in ${worktree}: ${viewer ? `${viewer} has view-only access` : "view-only access"}.`,
          );
        }
        if (file) {
          blocks.push({ tag: "edited", text: file }, { tag: "diff", text: body.join("\n") });
        } else {
          for (const path of body) {
            blocks.push({ tag: path.startsWith("… (+") ? "text" : tag, text: path });
          }
        }
        break;
      }

      default:
        blocks.push({ tag: "text", text: line });
    }
  }
  // Delta names the worktree in Git and sparse summaries. View-only warnings also name it.
  if (!truncated && worktrees === 1 && (namedInSummary || warnings.length)) {
    blocks.shift();
  }
  if (truncated) {
    blocks.push({ tag: "text", text: OVERSIZED_TRUNCATION_NOTICE.trim() });
  }
  if (omittedViewOnlyChanges) {
    warnings.push("Delta couldn't record changes in a view-only worktree omitted by truncation.");
  }
  return { blocks, warning: warnings.join("\n") };
}

export function remoteDeliveryKey(message: RemoteMessage): string {
  const tag = message.tag === "land_result" || message.tag === "tool_output" ? "transcript_item" : message.tag;
  return `${tag}:${message.id}`;
}

export function watchItemId(key: string): string | null {
  const separator = key.indexOf(":");
  if (separator <= 0 || key.startsWith("comment:")) return null;
  return key.slice(separator + 1) || null;
}

export function remoteMessageKeys(entries: readonly SessionEntry[]): Set<string> {
  const keys = new Set<string>();
  for (const entry of entries) {
    const key = remoteMessageKey(entry);
    if (key !== null) {
      keys.add(key);
    }
  }
  return keys;
}

function remoteMessageKey(entry: SessionEntry | undefined): string | null {
  return entry?.type === "custom_message" &&
    entry.customType === REMOTE_MESSAGE_TYPE &&
    isRecord(entry.details) &&
    isNonEmptyString(entry.details.key)
    ? entry.details.key
    : null;
}

function oneLine(text: string): string {
  return stripVTControlCharacters(text).replace(/\s+/g, " ").trim();
}
