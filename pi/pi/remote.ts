import { stripVTControlCharacters } from "node:util";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { WorktreeRef } from "../../core/ids.ts";
import { isNonEmptyString, isRecord } from "../../core/json.ts";
import type { LandMetadataField } from "../../core/land-result.ts";
import type { RemoteMessage, RemoteOutputBlock } from "../../core/thread.ts";

export const REMOTE_MESSAGE_TYPE = "delta-remote-message";

export type RemoteDisplay = {
  author: string;
  person: string;
  action: string;
  quote: string | null;
  text: string;
  style?: "user" | "thinking";
  output?: { failed: boolean; blocks: readonly RemoteOutputBlock[] };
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
      display.output = { failed, blocks };
    } else {
      label = oneLine(message.label);
      text = stripVTControlCharacters(message.text);
      display.action = label;
      display.text =
        message.kind === "agent_note"
          ? text.replace(/^[^\n]*\n<(agent|session)-message\b[^>]*>\n([\s\S]*)\n<\/\1-message>\s*$/, "$2")
          : text;
      if (message.kind === "thinking") {
        display.style = "thinking";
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

export function remoteDeliveryKey(message: RemoteMessage): string {
  const tag = message.tag === "land_result" || message.tag === "tool_output" ? "transcript_item" : message.tag;
  return `${tag}:${message.id}`;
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
