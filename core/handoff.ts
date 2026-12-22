// Match Delta's acp_harness/src/handoff.rs and delta_runner/src/summary.rs.
const TRANSCRIPT_BYTES = 256 * 1024;
const RESULT_BYTES = 64 * 1024;
const SINGLE_RESULT_BYTES = 16 * 1024;
const TRUNCATED = "\n[... message truncated ...]";
// Unlike a single ACP transcript, each retained row has its own message envelope.
const FRAMING_BYTES = 8 * 4;
const encoder = new TextEncoder();

export type HandoffItem = {
  text: string;
  tag: "user" | "assistant" | "tool" | "thinking" | "received";
  turnId?: string;
  truncated?: boolean;
  source?: { threadId: string; itemId: string };
};

/** Return one slot per input so local messages interleaved with the handoff never move. */
export function handoff(items: readonly HandoffItem[], availableBytes: number, hint: string, linkedThread?: string) {
  const content = items.map<string | null>(() => null);
  const groups: Group[] = [];
  let size = 0;
  let longestSource = 0;
  let longestId = 0;
  for (const [index, item] of items.entries()) {
    if (item.tag === "thinking") continue;
    if (item.source) {
      const { threadId, itemId } = item.source;
      const overhead = threadId === linkedThread ? " First: ".length : retrieval("", "").length + threadId.length;
      longestSource = Math.max(longestSource, overhead + itemId.length);
      longestId = Math.max(longestId, item.source.itemId.length);
    }
    const user = item.tag === "user";
    let group = groups.at(-1);
    if (!group || !item.turnId || group.turn !== item.turnId || group.user !== user) {
      group = { turn: item.turnId, user, start: index, bytes: 0 };
      groups.push(group);
    }
    const text = item.tag === "tool" ? item.text.split("\n\n", 1)[0]! : item.text;
    content[index] = text;
    const cost = bytes(text) + FRAMING_BYTES;
    group.bytes += cost;
    size += cost;
  }
  if (!groups.length) return { content, shortened: false };

  const budget = Math.max(0, Math.min(TRANSCRIPT_BYTES, availableBytes));
  // Stop at the first result that won't fit. Don't process megabytes of
  // older tool output when even the headers exceed the budget.
  let resultBytes = 0;
  let shortened = size > budget;
  const kept: { index: number; text: string; bytes: number }[] = [];
  if (!shortened) {
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]!;
      if (item.tag !== "tool" || item.text === content[index]) continue;
      const raw = item.text.slice(content[index]!.length + 2);
      const result = prefix(raw, SINGLE_RESULT_BYTES);
      const marker = result === raw ? "" : "\n[... tool result truncated ...]";
      const text = `\n\n${result}${marker}`;
      const length = bytes(text);
      if (resultBytes + length > Math.min(RESULT_BYTES, budget - size)) {
        shortened = true;
        break;
      }
      shortened ||= marker !== "" || item.truncated === true;
      kept.push({ index, text, bytes: length });
      resultBytes += length;
    }
  }
  // Reserving the hint can itself change which item is omitted first.
  const base = bytes(hint) + 2;
  const single = base + longestSource;
  const room = shortened ? budget - FRAMING_BYTES : 0;
  const both = single + bytes(gapNotice(items.length, "")) + longestId;
  let noticeBytes = single <= room ? single : base <= room ? base : 0;
  if (longestSource && size + single > budget && both <= room) {
    noticeBytes = both;
  }
  let remaining = budget - noticeBytes;
  for (const result of kept) {
    if (result.bytes > remaining - size) break;
    content[result.index] += result.text;
    remaining -= result.bytes;
  }

  const marker = size > remaining ? trimHistory(content, groups, remaining) : groups[0]!.start;
  if (noticeBytes) {
    let omitted = 0;
    let source: HandoffItem["source"];
    for (let i = 0; i < marker; i++) {
      const item = items[i]!;
      if (item.tag === "thinking" || content[i] !== null) continue;
      omitted++;
      source ??= item.source;
    }
    const after = source && content[marker] !== null ? items[marker]!.source : undefined;
    source ??= items.find(
      (item, i) => item.source && item.tag !== "thinking" && (item.truncated || content[i] !== item.text),
    )?.source;
    let notice = hint;
    if (source && single <= noticeBytes) {
      notice +=
        source.threadId === linkedThread ? ` First: ${source.itemId}` : retrieval(source.threadId, source.itemId);
      if (after && after.threadId === source.threadId && after.itemId !== source.itemId && both <= noticeBytes) {
        notice += gapNotice(omitted, after.itemId);
      }
    }
    content[marker] = `${notice}\n\n${content[marker] ?? ""}`;
  }
  return { content, shortened };
}

function retrieval(threadId: string, itemId: string) {
  return ` Recover with \`delta thread show ${threadId} --format messages --from-item ${itemId}\`. Verify omitted tool output.`;
}

function gapNotice(count: number, afterId: string) {
  return ` (${count} transcript item${count === 1 ? "" : "s"} omitted) Resumes: ${afterId}`;
}

type Group = { turn?: string; user: boolean; start: number; bytes: number };

/** Keep the latest exchange, the opening message if possible, then a contiguous tail. */
function trimHistory(content: (string | null)[], groups: Group[], budget: number): number {
  const lastUser = groups.findLastIndex((group) => group.user);
  const latest = lastUser < 0 ? groups.length - 1 : lastUser;
  const request = groups[latest]!;
  const replyBytes = groups.slice(latest + 1).reduce((sum, group) => sum + group.bytes, 0);
  let free = budget - request.bytes - replyBytes;
  if (free >= 0) {
    const keepFirst = groups[0]!.bytes <= free;
    if (keepFirst) {
      free -= groups[0]!.bytes;
    }
    let tail = latest;
    while (tail > 0 && groups[tail - 1]!.bytes <= free) {
      free -= groups[--tail]!.bytes;
    }
    content.fill(null, groups[keepFirst ? 1 : 0]!.start, groups[tail]!.start);
    return groups[tail]!.start;
  }

  // Split an oversized exchange between the request and reply, transferring
  // any unused request space to the reply.
  content.fill(null, 0, request.start);
  const replyStart = groups[latest + 1]?.start ?? content.length;
  const reserved = Math.min(replyBytes, Math.floor(budget / 2));
  const used = keepPrefix(content, request.start, replyStart, budget - reserved);
  keepPrefix(content, replyStart, content.length, budget - used);
  const first = content.findIndex((text) => text !== null);
  return first < 0 ? request.start : first;
}

function keepPrefix(content: (string | null)[], start: number, end: number, budget: number): number {
  let used = 0;
  for (let i = start; i < end; i++) {
    const text = content[i];
    if (text == null) continue;
    const cost = bytes(text) + FRAMING_BYTES;
    if (used + cost <= budget) {
      used += cost;
      continue;
    }
    const limit = budget - used - FRAMING_BYTES - bytes(TRUNCATED);
    content.fill(null, i, end);
    if (limit > 0) {
      const clipped = prefix(text, limit) + TRUNCATED;
      content[i] = clipped;
      used += bytes(clipped) + FRAMING_BYTES;
    }
    break;
  }
  return used;
}

function bytes(text: string) {
  return encoder.encode(text).length;
}

function prefix(text: string, limit: number) {
  if (bytes(text) <= limit) return text;
  const { read } = encoder.encodeInto(text, new Uint8Array(limit));
  return text.slice(0, read);
}
