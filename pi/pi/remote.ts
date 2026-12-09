import { stripVTControlCharacters } from "node:util";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isNonEmptyString, isRecord } from "../core/json.ts";
import type { RemoteMessage } from "../core/session.ts";

export const REMOTE_MESSAGE_TYPE = "delta-remote-message";

export type RemoteDisplay = { author: string; person: string; action: string; quote: string | null; text: string };

export function remoteMessageEntry(message: RemoteMessage): {
  customType: typeof REMOTE_MESSAGE_TYPE;
  content: string;
  display: boolean;
  details: { key: string; display?: RemoteDisplay };
} {
  if (message.tag === "recovery_fork") {
    const text = stripVTControlCharacters(message.text);
    return {
      customType: REMOTE_MESSAGE_TYPE,
      content: `[Delta] ${text}`,
      display: true,
      details: { key: `${message.tag}:${message.id}` },
    };
  }

  const name = oneLine(message.author.name ?? "");
  const author = name || (message.agent ? "Delta agent" : "Someone in Delta");
  const text = stripVTControlCharacters(message.text);
  const path = message.tag === "comment" && message.path !== null ? oneLine(message.path) : null;
  const quote = message.tag === "comment" && message.quote !== null ? stripVTControlCharacters(message.quote) : null;
  let heading = "wrote";
  let action = message.agent ? "(agent)" : "(person)";
  if (message.tag === "comment") {
    if (message.agent) {
      heading = "replied to a comment";
      action = "(agent) replied";
    } else {
      heading = path === null ? "commented" : `commented on ${path}`;
      action = path === null && quote !== null ? "commented on" : heading;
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
      key: `${message.tag}:${message.id}`,
      display: { author, person: message.author.userId ?? `name:${name}`, action, quote, text },
    },
  };
}

export function remoteMessageKeys(entries: readonly SessionEntry[]): Set<string> {
  const keys = new Set<string>();
  for (const entry of entries) {
    if (
      entry.type === "custom_message" &&
      entry.customType === REMOTE_MESSAGE_TYPE &&
      isRecord(entry.details) &&
      isNonEmptyString(entry.details.key)
    ) {
      keys.add(entry.details.key);
    }
  }
  return keys;
}

function oneLine(text: string): string {
  return stripVTControlCharacters(text).replace(/\s+/g, " ").trim();
}
