import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { parseSkillBlock } from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isNonEmptyString, isPositiveSafeInt, isRecord } from "../../core/json.ts";
import type {
  AppendRecord,
  ContentBlock,
  RecordedStopReason,
  RecordingUpdate,
  ToolCallContent,
  ToolKind,
  ToolLocation,
} from "../../core/runtime/cli.ts";
import type { RecordingCursor } from "../../core/thread.ts";
import { REMOTE_MESSAGE_TYPE } from "./remote.ts";

export const TURN_ENTRY = "delta-turn";
export type TurnEntry = { id: string } & ({ tag: "start" } | { tag: "finish"; stopReason: RecordedStopReason | null });

export type EntryRecords = {
  readonly entryId: string;
  readonly updates: RecordingUpdate[];
  readonly turn?: TurnEntry;
};

export type SequencedRecord = AppendRecord & {
  // A retry starts at the first unacknowledged entry, even if some of its records landed.
  readonly completesEntryId: string | null;
};

export type TranscriptOptions = { titleFromPrompt?: boolean; subagent?: string };

// pi-subagents writes a new intercom routing ID on every revival. It isn't a rename.
const ROUTING_NAME = /^subagent-[a-z0-9_-]+-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?:-\d+)?$/;

export function translateEntries(
  entries: readonly SessionEntry[],
  startIndex: number,
  cwd: string,
  { titleFromPrompt = false, subagent }: TranscriptOptions = {},
): EntryRecords[] {
  const fallback = titleFromPrompt || subagent ? firstPromptTitle(entries, subagent) : null;
  const result: EntryRecords[] = [];
  for (let i = Math.max(0, startIndex); i < entries.length; i++) {
    const entry = entries[i]!;
    if (subagent && entry.type === "session_info" && ROUTING_NAME.test(entry.name ?? "")) continue;
    const turn = readTurnEntry(entry);
    if (turn !== null) {
      result.push({ entryId: entry.id, updates: [], turn });
      continue;
    }
    const updates = translateEntry(entry, cwd);
    if (fallback?.index === i) {
      updates.push({ sessionUpdate: "session_info_update", title: fallback.title });
    }
    if (updates.length > 0) {
      result.push({ entryId: entry.id, updates });
    }
  }

  return result;
}

export function sequenceEntries(
  entries: readonly EntryRecords[],
  cursor: RecordingCursor,
  liveTurnId: string | null = null,
): { records: SequencedRecord[]; claim?: RecordingCursor; needsAnotherPass: boolean } {
  const records: SequencedRecord[] = [];
  let sequence = cursor.sequence;
  let scope = cursor.turn;

  for (const entry of entries) {
    const turn = entry.turn;
    if (turn?.tag === "start" && scope?.id !== turn.id) {
      // Persist either decision before sending the next sequence. A later
      // live writer must not claim a start already skipped by backfill.
      if (records.length > 0) return { records, needsAnotherPass: true };
      if (turn.id !== liveTurnId) {
        return { records, claim: { entryId: entry.entryId, sequence }, needsAnotherPass: true };
      }
      return { records, claim: { ...cursor, turn: { id: turn.id, sequence } }, needsAnotherPass: true };
    }
    // Only a truncation warning needs to survive an unclaimed turn's finish.
    if (turn?.tag === "finish" && scope?.id !== turn.id && (scope || turn.stopReason !== "max_tokens")) continue;

    const updates: readonly RecordingUpdate[] =
      turn?.tag === "start"
        ? [{ sessionUpdate: "state_update", state: "running" }]
        : turn?.tag === "finish"
          ? [turnFinish(turn.stopReason)]
          : entry.updates;
    const lastIndex = updates.length - 1;
    for (let i = 0; i <= lastIndex; i++) {
      const update = updates[i]!;
      const record = { sequence, update, completesEntryId: i === lastIndex ? entry.entryId : null };
      if (update.sessionUpdate === "session_info_update") {
        records.push(record);
      } else if (scope) {
        records.push({ ...record, turnSequence: scope.sequence });
      } else if (update.sessionUpdate === "user_message") {
        records.push(record);
      } else {
        // After a live turn, Delta fences unscoped output unless it is explicitly imported.
        records.push({ ...record, historical: true });
      }
      sequence += 1;
    }
    if (turn?.tag === "finish") {
      scope = undefined;
    }
  }

  return { records, needsAnotherPass: false };
}

export function readTurnEntry(entry: SessionEntry): TurnEntry | null {
  if (entry.type !== "custom" || entry.customType !== TURN_ENTRY) return null;
  const data: unknown = entry.data;
  if (!isRecord(data) || !isNonEmptyString(data.id)) return null;
  if (data.tag === "start") return { tag: "start", id: data.id };
  if (data.tag === "finish") {
    const { id, stopReason, aborted } = data;
    switch (stopReason) {
      case null:
      case "end_turn":
      case "cancelled":
      case "max_tokens":
      case "error":
        return { tag: "finish", id, stopReason };
    }
    // Already-recorded turns must keep their original finish payload on retry.
    if (typeof aborted === "boolean") {
      return { tag: "finish", id, stopReason: aborted ? "cancelled" : "end_turn" };
    }
  }
  return null;
}

function turnFinish(stopReason: RecordedStopReason | null): RecordingUpdate {
  const idle = { sessionUpdate: "state_update", state: "idle" } as const;
  if (stopReason === "error") {
    return { ...idle, stopReason, error: { code: -32603, message: "External producer reported an error" } };
  }
  return stopReason === null ? idle : { ...idle, stopReason };
}

export function advanceCursor(
  cursor: RecordingCursor,
  records: readonly SequencedRecord[],
  acknowledged: number,
): RecordingCursor {
  let next = cursor;
  const limit = Math.min(acknowledged, records.length);

  for (let i = 0; i < limit; i++) {
    const record = records[i]!;
    if (record.completesEntryId !== null) {
      const finished = record.update.sessionUpdate === "state_update" && record.update.state === "idle";
      next = {
        entryId: record.completesEntryId,
        sequence: record.sequence + 1,
        ...(!finished && next.turn !== undefined ? { turn: next.turn } : {}),
      };
    }
  }

  return next;
}

function translateEntry(entry: SessionEntry, cwd: string): RecordingUpdate[] {
  switch (entry.type) {
    case "message":
      return translateMessage(entry.id, entry.message, cwd);

    case "custom_message":
      return entry.display && entry.customType !== REMOTE_MESSAGE_TYPE ? userMessage(entry.id, entry.content) : [];

    case "session_info": {
      const title = cleanTitle(entry.name);
      return title !== null ? [{ sessionUpdate: "session_info_update", title }] : [];
    }

    case "compaction":
      // TODO: Record compaction entries once delta thread append supports compaction_update.
      return [];

    case "thinking_level_change":
    case "model_change":
    case "usage":
    case "branch_summary":
    case "custom":
    case "label":
    case "context_edit":
      return [];
  }
}

type SessionMessage = Extract<SessionEntry, { type: "message" }>["message"];
type BashExecutionMessage = Extract<SessionMessage, { role: "bashExecution" }>;

function translateMessage(entryId: string, message: SessionMessage, cwd: string): RecordingUpdate[] {
  switch (message.role) {
    case "user":
      return userMessage(entryId, userPrompt(message.content));

    case "assistant": {
      const updates: RecordingUpdate[] = [];
      let textRun: ContentBlock[] = [];
      let firstTextIndex = 0;

      const flushText = (): void => {
        if (textRun.length === 0) return;
        updates.push({
          sessionUpdate: "agent_message",
          messageId: `${entryId}:message:${firstTextIndex}`,
          content: textRun,
        });
        textRun = [];
      };

      for (let index = 0; index < message.content.length; index++) {
        const part = message.content[index]!;

        switch (part.type) {
          case "text":
            if (part.text.trim().length === 0) break;
            if (textRun.length === 0) {
              firstTextIndex = index;
            }
            textRun.push({ type: "text", text: part.text });
            break;

          case "thinking": {
            const text = part.redacted ? "[redacted thinking]" : part.thinking;
            if (!part.redacted && text.trim().length === 0) break;

            flushText();
            updates.push({
              sessionUpdate: "agent_thought",
              messageId: `${entryId}:thought:${index}`,
              content: [{ type: "text", text }],
            });
            break;
          }

          case "toolCall": {
            if (part.id.length === 0) break;
            flushText();

            const name = part.name || "tool";
            const info = toolInfo(name, part.arguments, cwd);
            updates.push({
              sessionUpdate: "tool_call_update",
              toolCallId: part.id,
              name,
              title: info.title,
              kind: info.kind,
              status: "in_progress",
              rawInput: part.arguments ?? {},
              ...(info.locations.length > 0 ? { locations: info.locations } : {}),
            });
            break;
          }
        }
      }

      flushText();
      return updates;
    }

    case "toolResult": {
      if (message.toolCallId.length === 0) return [];

      const edit = !message.isError && message.toolName === "edit" ? editResult(message.details, cwd) : null;
      const content: ToolCallContent[] =
        edit?.content ??
        message.content
          .filter((block) => block.type === "image" || (block.type === "text" && block.text.length > 0))
          .map((block) => ({ type: "content", content: convertContentBlock(block) }));
      return [
        {
          sessionUpdate: "tool_call_update",
          toolCallId: message.toolCallId,
          status: message.isError ? "failed" : "completed",
          content,
          ...(edit !== null ? { locations: edit.locations, rawOutput: null } : {}),
        },
      ];
    }

    case "bashExecution": {
      if (message.excludeFromContext) return [];
      const text = formatBashExecution(message);
      return [{ sessionUpdate: "user_message", messageId: entryId, content: [{ type: "text", text }] }];
    }

    case "custom":
      return message.display ? userMessage(entryId, message.content) : [];

    case "system":
    case "branchSummary":
    case "compactionSummary":
      return [];
  }
}

// Pi saves /skill commands expanded, including the absolute installation path.
function userPrompt(content: string | (TextContent | ImageContent)[]): string | (TextContent | ImageContent)[] {
  const first = typeof content === "string" ? content : content[0]?.type === "text" ? content[0].text : null;
  if (!first?.startsWith("<skill ")) return content;
  const skill = parseSkillBlock(first);
  if (!skill) return content;
  const text = `/skill:${skill.name}${skill.userMessage ? ` ${skill.userMessage}` : ""}`;
  return typeof content === "string" ? text : [{ type: "text", text }, ...content.slice(1)];
}

function userMessage(messageId: string, value: string | readonly (TextContent | ImageContent)[]): RecordingUpdate[] {
  const blocks: readonly (TextContent | ImageContent)[] =
    typeof value === "string" ? [{ type: "text", text: value }] : value;
  const content = blocks
    .filter((block) => block.type === "image" || (block.type === "text" && block.text.trim().length > 0))
    .map(convertContentBlock);
  return content.length > 0 ? [{ sessionUpdate: "user_message", messageId, content }] : [];
}

function convertContentBlock(part: TextContent | ImageContent): ContentBlock {
  if (part.type === "text") return { type: "text", text: part.text };

  if (isNonEmptyString(part.mimeType) && isValidBase64(part.data)) {
    return { type: "image", data: part.data, mimeType: part.mimeType };
  }
  return { type: "text", text: "[Image attachment could not be recorded]" };
}

function isValidBase64(value: string): boolean {
  // Delta rejects noncanonical padding bits that Node's decoders accept.
  if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    return false;
  }

  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  if (value.endsWith("==")) {
    return (alphabet.indexOf(value.charAt(value.length - 3)) & 15) === 0;
  }
  if (value.endsWith("=")) {
    return (alphabet.indexOf(value.charAt(value.length - 2)) & 3) === 0;
  }
  return true;
}

function toolInfo(
  name: string,
  args: unknown,
  cwd: string,
): { title: string; kind: ToolKind; locations: ToolLocation[] } {
  const value = isRecord(args) ? args : {};
  const str = (key: string): string | null => {
    const field = value[key];
    return typeof field === "string" && field.length > 0 ? field : null;
  };
  const clean = (title: string, kind: ToolKind, locations: ToolLocation[] = []) => ({
    title: title.replace(/\s+/g, " ").trim(),
    kind,
    locations,
  });

  switch (name) {
    case "bash":
      return clean(str("command") ?? "Bash", "execute");

    case "powershell":
      return clean(str("command") ?? "PowerShell", "execute");

    case "read": {
      const rawPath = str("path");
      const resolved = rawPath !== null ? resolveToolPath(rawPath, cwd) : null;
      const displayPath = rawPath !== null ? displayToolPath(rawPath, resolved, cwd) : "File";
      const offset = positiveU32(value.offset);
      const limit = positiveU32(value.limit);
      const range =
        limit !== null
          ? ` (${offset ?? 1} - ${(offset ?? 1) + limit - 1})`
          : offset !== null
            ? ` (from line ${offset})`
            : "";
      const locations = resolved !== null ? [{ path: resolved, ...(offset !== null ? { line: offset } : {}) }] : [];
      return clean(`Read ${displayPath}${range}`, "read", locations);
    }

    case "edit":
    case "write": {
      const verb = name === "edit" ? "Edit" : "Write";
      const rawPath = str("path");
      const resolved = rawPath !== null ? resolveToolPath(rawPath, cwd) : null;
      const displayPath = rawPath !== null ? displayToolPath(rawPath, resolved, cwd) : null;
      const locations = resolved !== null ? [{ path: resolved }] : [];
      return clean(displayPath !== null ? `${verb} ${displayPath}` : verb, "edit", locations);
    }

    case "grep": {
      const parts = ["grep"];
      if (value.ignoreCase === true) {
        parts.push("-i");
      }
      if (value.literal === true) {
        parts.push("-F");
      }
      const context = positiveU32(value.context);
      if (context !== null) {
        parts.push(`-C ${context}`);
      }
      const glob = str("glob");
      if (glob !== null) {
        parts.push(`--glob "${glob}"`);
      }
      const pattern = str("pattern");
      if (pattern !== null) {
        parts.push(`"${pattern}"`);
      }
      const rawPath = str("path");
      if (rawPath !== null) {
        parts.push(displayToolPath(rawPath, resolveToolPath(rawPath, cwd), cwd));
      }
      return clean(parts.join(" "), "search");
    }

    case "find": {
      const pattern = str("pattern");
      const rawPath = str("path");
      const parts = ["Find"];
      if (rawPath !== null) {
        parts.push(`\`${displayToolPath(rawPath, resolveToolPath(rawPath, cwd), cwd)}\``);
      }
      if (pattern !== null) {
        parts.push(`\`${pattern}\``);
      }
      return clean(parts.join(" "), "search");
    }

    case "ls": {
      const rawPath = str("path");
      const displayPath = rawPath !== null ? displayToolPath(rawPath, resolveToolPath(rawPath, cwd), cwd) : ".";
      return clean(`List ${displayPath}`, "read");
    }

    default: {
      const mcp = parseMcpToolName(name);
      const label = mcp !== null ? `${mcp.server}: ${mcp.tool}` : name || "Tool";
      const rawPath = firstPathField(value);
      const resolved = rawPath !== null ? resolveToolPath(rawPath, cwd) : null;
      const locations = resolved !== null ? [{ path: resolved }] : [];
      return clean(label, inferToolKind(mcp?.tool ?? name), locations);
    }
  }
}

function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice("mcp__".length);
  const index = rest.indexOf("__");
  if (index <= 0 || index + 2 >= rest.length) return null;
  return { server: rest.slice(0, index), tool: rest.slice(index + 2) };
}

function inferToolKind(name: string): ToolKind {
  const lowered = name.toLowerCase();
  if (/(^|_)(grep|glob|find|search|ls|list)($|_)/.test(lowered)) return "search";
  if (/(fetch|web|http|browse|url)/.test(lowered)) return "fetch";
  if (/(^|_)(delete|remove|rm)($|_)/.test(lowered)) return "delete";
  if (/(^|_)(move|rename|mv)($|_)/.test(lowered)) return "move";
  if (/(think|plan|todo|reason)/.test(lowered)) return "think";
  if (/(^|_)(run|exec|shell|command)($|_)/.test(lowered)) return "execute";
  return "other";
}

function firstPathField(value: Record<string, unknown>): string | null {
  for (const key of ["path", "file_path", "filePath", "file"]) {
    const field = value[key];
    if (typeof field === "string" && field.length > 0) return field;
  }
  return null;
}

function editResult(details: unknown, cwd: string): { content: ToolCallContent[]; locations?: ToolLocation[] } | null {
  if (!isRecord(details) || !isNonEmptyString(details.patch)) return null;

  // Pi's edit tool writes the same path verbatim in both headers, without timestamps.
  const header = /^--- ([^\n]+)\n\+\+\+ \1\n(?=@@ )/.exec(details.patch);
  if (header === null) return null;

  const rawPath = header[1];
  if (rawPath === undefined || rawPath === "/dev/null") return null;

  const absolutePath = resolveToolPath(rawPath, cwd);
  if (absolutePath === null) return null;

  const line = positiveU32(details.firstChangedLine);
  return {
    content: [
      {
        type: "diff",
        changes: [{ operation: "modify", path: absolutePath }],
        patch: { format: "git_patch", text: details.patch.slice(header[0].length) },
      },
    ],
    locations: line !== null ? [{ path: absolutePath, line }] : undefined,
  };
}

function positiveU32(value: unknown): number | null {
  return isPositiveSafeInt(value) && value <= 0xffff_ffff ? value : null;
}

function resolveToolPath(rawPath: string, cwd: string): string | null {
  if (/[\r\n\0]/.test(rawPath)) return null;

  const trimmed = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
  if (trimmed.length === 0) return null;

  const expanded =
    trimmed === "~"
      ? homedir()
      : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? resolve(homedir(), trimmed.slice(2))
        : trimmed;

  const resolved = resolve(cwd, expanded);
  return resolved.startsWith("/") ? resolved : null;
}

function displayToolPath(rawPath: string, resolved: string | null, cwd: string): string {
  if (resolved === null) return rawPath;

  const rel = relative(cwd, resolved);
  if (rel.length === 0) return ".";
  if (!rel.startsWith("..") && !isAbsolute(rel)) {
    return rel.replaceAll("\\", "/");
  }
  return resolved;
}

function formatBashExecution(message: BashExecutionMessage): string {
  const parts: string[] = [];

  if (/[\r\n]/.test(message.command)) {
    parts.push(`Ran\n\n${fencedBlock(message.command)}`);
  } else {
    const ticks = backtickDelimiter(message.command, 1);
    const pad = message.command.startsWith("`") || message.command.endsWith("`") ? " " : "";
    parts.push(`Ran ${ticks}${pad}${message.command}${pad}${ticks}`);
  }

  if (message.output.length > 0) {
    parts.push(fencedBlock(message.output));
  } else {
    parts.push("(no output)");
  }

  if (message.cancelled) {
    parts.push("(command cancelled)");
  } else if (message.exitCode !== undefined && message.exitCode !== 0) {
    parts.push(`Command exited with code ${message.exitCode}`);
  }

  if (message.truncated && message.fullOutputPath) {
    parts.push(`[Output truncated. Full output: ${message.fullOutputPath}]`);
  }

  return parts.join("\n\n");
}

function backtickDelimiter(text: string, minimum: number): string {
  let length = minimum;
  for (const match of text.matchAll(/`+/g)) {
    length = Math.max(length, match[0].length + 1);
  }
  return "`".repeat(length);
}

function fencedBlock(text: string): string {
  const fence = backtickDelimiter(text, 3);
  return `${fence}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

function firstPromptTitle(
  entries: readonly SessionEntry[],
  subagent?: string,
): { index: number; title: string } | null {
  for (const [index, entry] of entries.entries()) {
    // Only earlier names suppress the fallback: a later rename must not change replayed sequences.
    if (entry.type === "session_info" && cleanTitle(entry.name) !== null) {
      if (subagent && ROUTING_NAME.test(entry.name ?? "")) continue;
      return null;
    }
    if (entry.type !== "message" || entry.message.role !== "user") continue;

    const content = userPrompt(entry.message.content);
    const text =
      typeof content === "string"
        ? content
        : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    // A fork's first prompt wraps the actual task in a delegation preamble.
    const prompt = subagent
      ? text.replace(/^Task: You are a delegated subagent.*?\n\nTask:\n/s, "").replace(/^Task:\s*/, "")
      : text;
    const first = prompt.split("\n").find((line) => line.trim());
    const title = cleanTitle(subagent && first ? `${subagent} · ${first}` : first, 80);
    if (title !== null) return { index, title };
  }
  return null;
}

function cleanTitle(raw: string | undefined, limit = 200): string | null {
  if (raw === undefined) return null;

  const line = raw.replace(/\s+/g, " ").trim();
  if (line.length === 0) return null;
  if (line.length <= limit) return line;

  let end = limit - 1;
  if (line.charCodeAt(end - 1) >= 0xd800 && line.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return `${line.slice(0, end)}…`;
}
