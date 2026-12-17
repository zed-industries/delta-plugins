import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { CustomMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getCapabilities, hyperlink, setCapabilities, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import { opId, producerId, Thread, threadId } from "../../core/index.ts";
import type { Failure, Publication, ReadyMounts, ThreadMountState } from "../../core/index.ts";
import { worktreeRef } from "../../core/ids.ts";
import { remoteMessageEntry } from "../pi/remote.ts";
import {
  createStatusBarComponent,
  formatFailure,
  formatNotice,
  renderRemoteMessage,
  renderStatusBar,
} from "../pi/ui.ts";
import type { RetryCommand, StatusBarTheme } from "../pi/ui.ts";

const plainTheme: StatusBarTheme = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

const privatePub: Publication = { organizationId: "org_1", organizationName: "Acme", visibility: "private" };
const orgPub: Publication = { organizationId: "org_1", organizationName: "Acme", visibility: "organization" };
const unnamedOrgPub: Publication = { organizationId: "org_1", organizationName: null, visibility: "organization" };

test.each([false, true])("remote user messages never emit shell prompt markers (indent: %s)", (indent) => {
  initTheme("dark", false);
  const entry = remoteMessageEntry({
    tag: "message",
    id: "m",
    author: { name: "Ada", userId: null },
    agent: false,
    text: "No **thanks**",
  });
  const details = { ...entry.details, display: { ...entry.details.display, indent } };
  const component = new CustomMessageComponent(
    { ...entry, details, role: "custom", timestamp: 0 },
    renderRemoteMessage,
  );
  const lines = component.render(80);
  expect(plainLines(lines).at(-1)).toBe(`${indent ? "    " : "  "}No thanks`);
  expect(lines.join("\n")).not.toContain("\x1b]133;");
});

test("Pi draws messages and comments under their author, and recovery as a short explanation", () => {
  initTheme("dark", false);
  const author = { name: "Ada", userId: "user-ada" };
  const message = remoteMessageEntry({ tag: "message", id: "m", author, agent: false, text: "No **thanks**" });
  const reply = remoteMessageEntry({ tag: "message", id: "a", author, agent: true, text: "You're **welcome**" });
  const comment = remoteMessageEntry({
    tag: "comment",
    id: "c",
    author,
    agent: false,
    chain: "c",
    afterId: null,
    target: { kind: "file", worktree: null, path: "note.txt", lines: [{ first: 42, last: 43 }] },
    quote: "The original passage is longer than the width below.",
    text: "Could this be simpler?",
  });
  expect(render(message, 80)).toEqual(["  Ada (person)", "   No thanks"]);
  expect(render(reply, 80)).toEqual(["  Ada (agent)", "  You're welcome"]);
  const fullComment = [
    "  Ada commented on note.txt:42–43",
    "  │ The original passage is longer than the width below.",
    "  Could this be simpler?",
  ];
  expect(render(comment, 80)).toEqual(fullComment);

  const narrow = render(comment, 32);
  const quoteLines = narrow.filter((line) => line.startsWith("  │ "));
  expect(quoteLines.length).toBeGreaterThan(1);
  expect(quoteLines.map((line) => line.slice("  │ ".length)).join(" ")).toBe(
    "The original passage is longer than the width below.",
  );
  expect(narrow.every((line) => visibleWidth(line) <= 32)).toBe(true);

  const transcript = remoteMessageEntry({
    tag: "comment",
    id: "transcript",
    author,
    agent: false,
    chain: "transcript",
    afterId: null,
    target: { kind: "transcript" },
    quote: "First\nSecond\nThird\nFourth\nFifth",
    text: "What about timeouts?",
  });
  const preview = render(transcript, 80);
  expect(preview[0]).toBe("  Ada commented on a message");
  expect(preview).not.toContain("  │ Fifth");
  expect(preview.at(-2)).toContain("to expand");
  expect(render(transcript, 80, true)).toContain("  │ Fifth");

  const commentEntry = { type: "custom_message" as const, ...comment, id: "entry-c", parentId: null, timestamp: "" };
  const transcriptEntry = {
    type: "custom_message" as const,
    ...transcript,
    id: "entry-transcript",
    parentId: commentEntry.id,
    timestamp: "",
  };
  const commentReply = {
    tag: "comment" as const,
    id: "reply",
    author,
    agent: true,
    chain: "c",
    afterId: "c",
    target: null,
    quote: null,
    text: "I'll simplify it.",
  };
  expect(render(remoteMessageEntry(commentReply, { branch: [commentEntry], idle: true }), 80)).toEqual([
    "    Ada (agent) replied",
    "    I'll simplify it.",
  ]);
  const laterReply = remoteMessageEntry(commentReply, { branch: [commentEntry, transcriptEntry], idle: true });
  expect(render(laterReply, 80)).toEqual([
    "  Ada (agent) replied to Ada: “Could this be simpler?”",
    "  I'll simplify it.",
  ]);
  expect(laterReply.content).toBe("[Delta] Ada (agent) replied to a comment:\n\nI'll simplify it.");

  const recovery = remoteMessageEntry({
    tag: "recovery_fork",
    id: "f",
    text: [
      "Saved changes to a fork",
      '<local-changes-forked directory="C:\\projects\\sales &amp; ops" fork="fork">',
      "Run `delta worktree merge fork --into parent --version saved`.",
      "</local-changes-forked>",
    ].join("\n"),
  });
  expect(
    render(recovery, 80)
      .map((line) => line.trim())
      .join(" "),
  ).toBe(
    "Delta: Both the local checkout “sales & ops” and the shared worktree changed. Delta kept the shared changes and saved the local edits separately. You can ask the agent to show you the saved edits or merge them into the worktree.",
  );
  expect(recovery.content).toContain("delta worktree merge fork --into parent --version saved");
});

test.each(["completed", "failed", "stopped"])(
  "Pi folds a %s subagent's response without changing model input",
  (status) => {
    initTheme("dark", false);
    const title = `Agent ${status}: Review`;
    const text = [
      title,
      `<subagent-completion from="Review" sender_id="abc" status="${status}">`,
      "**Checked** `a &lt; b &amp;&amp; b &gt; c`",
      "</subagent-completion>",
      "Counts use source versions captured at completion.",
    ].join("\n");
    const entry = notice("agent_note", text);
    expect(render(entry, 80)).toEqual([`  model ${title}`]);
    expect(render(entry, 80, true)).toEqual([`  model ${title}`, "  Checked a < b && b > c"]);
    expect(entry.content).toContain(text);
  },
);

test("Pi leaves direct notes, plain reverts and literal XML visible", () => {
  initTheme("dark", false);
  for (const tag of ["agent-message", "session-message"]) {
    const entry = notice("agent_note", `Received message\n<${tag} from="Review">\nUse \`&lt;edited&gt;\`\n</${tag}>`);
    expect(render(entry, 80)).toEqual(['  model Message from "Review"', "  Use <edited>"]);
  }
  expect(render(notice("external_edits", "Reverted edits to README.md"), 80)).toContain(
    "  Reverted edits to README.md",
  );
  const literal = remoteMessageEntry({
    tag: "message",
    id: "m",
    author: { name: "Ada", userId: null },
    agent: true,
    text: 'Example\n```\n<subagent-completion from="Review">\nhello\n</subagent-completion>\n```',
  });
  expect(render(literal, 80).join("\n")).toContain('<subagent-completion from="Review">');
});

test("external edits fold by worktree but keep view-only warnings visible", () => {
  initTheme("dark", false);
  const text = `External changes: src/main.rs, README.md
<external-edits worktree="app &amp; web">
<created>
README.md
</created>
<deleted>
old/ (3 files)
</deleted>
<renamed>
a -> b
</renamed>
<skipped-untracked-directory path="tmp/"/>
<edited>
icon.png
</edited>
<edited file="lock" hunks="2"/>
<edited file="src/main.rs">
@@ -4,1 +7,1 @@
-before
+<created>&amp;</created>
</edited>
</external-edits>

<external-edits worktree="lib">
<sparse-checkout-changed from="all" to="src"/>
<git-head-moved from-branch="main" to-branch="dev" from-commit="123456789" to-commit="abcdef012" edited="2"/>
<not-recorded-view-only viewer="Ada">
local.txt
</not-recorded-view-only>
</external-edits>`;
  const entry = notice("external_edits", text);
  const folded = [
    "   External changes · src/main.rs, README.md",
    "   Delta couldn't record changes in lib: Ada has view-only access.",
  ];
  expect(render(entry, 100)).toEqual(folded);
  expect(render(entry, 100, true)).toEqual([
    ...folded,
    "   app & web",
    "   +  README.md",
    "   −  old/ (3 files)",
    "      a → b",
    "   ·  tmp/  (untracked directory skipped)",
    "   ~  icon.png",
    "   ~  lock (2 hunks)",
    "   ~  src/main.rs",
    "      @@ -4,1 +7,1 @@",
    "      -4 before",
    "      +7 <created>&amp;</created>",
    "   lib",
    "   all → src  · sparse checkout",
    "   main 1234567 → dev abcdef0 (2 edited)  · Git HEAD",
    "   !  local.txt  (not recorded)",
  ]);
  expect(entry.content).toContain(text);
});

test("a blank line before the worktree still produces an expandable Git update", () => {
  initTheme("dark", false);
  const entry = notice(
    "external_edits",
    `External changes: new commit 6c31227 in delta

<external-edits worktree="delta">
<git-head-moved from-branch="main" to-branch="main" from-commit="dbfc4f780" to-commit="6c31227f8"/>
</external-edits>`,
  );
  const summary = "   External changes · new commit 6c31227 in delta";
  expect(render(entry, 80)).toEqual([summary]);
  expect(render(entry, 80, true)).toEqual([summary, "   main dbfc4f7 → main 6c31227  · Git HEAD"]);
});

test("a single worktree named in the summary needs no separate heading", () => {
  initTheme("dark", false);
  const entry = notice(
    "external_edits",
    `External changes: sparse checkout changed in app
<external-edits worktree="app">
<sparse-checkout-changed from="full checkout" to="src"/>
</external-edits>`,
  );
  expect(render(entry, 80, true)).toEqual([
    "   External changes · sparse checkout changed in app",
    "   full checkout → src  · sparse checkout",
  ]);
});

test("a cut-off notice keeps the visible body and truncation marker, not partial closing tags", () => {
  initTheme("dark", false);
  const cut = "\n[Truncated: exceeds Delta's size limit]";
  const completion = notice(
    "agent_note",
    `Agent completed: Review\n<subagent-completion from="Review">\nDone\n</subagent-co${cut}`,
  );
  const edits = notice(
    "external_edits",
    `External changes: f\n<external-edits worktree="demo">\n<edited file="f">\n@@ -1 +1 @@\n+Done\n</edi${cut}`,
  );
  expect(render(completion, 80, true).slice(-2)).toEqual(["  Done", `  ${cut.trim()}`]);
  expect(render(edits, 80, true).slice(-2)).toEqual(["      +1 Done", `   ${cut.trim()}`]);
});

test("Pi links the comment filename only through the matching live checkout", () => {
  initTheme("dark", false);
  const capabilities = getCapabilities();
  setCapabilities({ ...capabilities, hyperlinks: true });
  try {
    const reference = worktreeRef("history#t=thread");
    let checkout = resolve("checkout");
    let mountedReference = worktreeRef("history#t=other");
    const render = (path: string, worktree = reference) => {
      const entry = remoteMessageEntry({
        tag: "comment",
        id: "comment",
        author: { name: "Ada", userId: null },
        agent: false,
        chain: "comment",
        afterId: null,
        target: { kind: "file", path, worktree, lines: [{ first: 4, last: 7 }] },
        quote: null,
        text: "Check this.",
      });
      return new CustomMessageComponent(
        { ...entry, role: "custom", timestamp: 0 },
        (message, options, theme) =>
          renderRemoteMessage(message, options, theme, (ref) => (ref === mountedReference ? checkout : null)),
        undefined,
        2,
      );
    };
    const component = render("src/my notes#1.txt");
    expect(component.render(90).join("\n")).not.toContain("\x1b]8;;file:");

    mountedReference = reference;
    const linked = component.render(90).join("\n");
    const firstUrl = pathToFileURL(resolve(checkout, "src/my notes#1.txt")).href;
    const [, linkAndRange = ""] = linked.split(`\x1b]8;;${firstUrl}\x1b\\`);
    const [label, range = ""] = linkAndRange.split("\x1b]8;;\x1b\\");
    expect(label).toContain("\x1b[4msrc/my notes#1.txt\x1b[24m");
    expect(stripVTControlCharacters(range)).toMatch(/^:4–7/);

    checkout = resolve("remount");
    expect(component.render(90).join("\n")).toContain(pathToFileURL(resolve(checkout, "src/my notes#1.txt")).href);
    expect(component.render(90).join("\n")).not.toContain(firstUrl);
    expect(render("../outside.txt").render(90).join("\n")).not.toContain("\x1b]8;;file:");

    setCapabilities({ ...capabilities, hyperlinks: false });
    expect(component.render(90).join("\n")).not.toContain("\x1b]8;;file:");
    expect(plainLines(component.render(90))[0]).toBe("  Ada commented on src/my notes#1.txt:4–7");
  } finally {
    setCapabilities(capabilities);
  }
});

test("landing results use a compact Pi card with safe metadata links", () => {
  initTheme("dark", false);
  const branch = "https://example.test/tree/main";
  const commit = "https://example.test/commit/abc1234";
  const result = remoteMessageEntry({
    tag: "land_result",
    id: "land",
    author: { name: null, userId: null },
    text: "Merged\nmain abc1234 CI passed\n\nUpdated the **notes**.",
    metadata: [
      { text: "main", url: branch },
      { text: "abc1234", url: commit },
      { text: "CI passed", url: "file:///tmp/ci" },
    ],
  });
  const render = (entry: typeof result, background: "toolSuccessBg" | "toolErrorBg") => {
    let theme: Theme | undefined;
    const component = new CustomMessageComponent(
      { ...entry, role: "custom", timestamp: 0 },
      (message, options, activeTheme) => {
        theme = activeTheme;
        return renderRemoteMessage(message, options, activeTheme);
      },
      undefined,
      2,
    );
    if (!theme) throw new Error("expected Pi to supply a theme");
    const backgroundAnsi = theme.getBgAnsi(background);
    const lines = component.render(80);
    expect(lines.some((line) => line.includes(backgroundAnsi))).toBe(true);
    return lines;
  };
  const lines = render(result, "toolSuccessBg");
  expect(plainLines(lines)).toEqual(["   Merged · Delta", "   main · abc1234 · CI passed", "   Updated the notes."]);
  const metadataLine = lines.find((line) => line.includes("CI passed"));
  expect(metadataLine).toContain(`\x1b]8;;${branch}\x1b\\`);
  expect(metadataLine).toContain(`\x1b]8;;${commit}\x1b\\`);
  expect(metadataLine).toContain("\x1b[4mmain\x1b[24m");
  expect(metadataLine).toContain("\x1b[4mabc1234\x1b[24m");
  expect(metadataLine).not.toContain("file://");
  expect(result.content).toBe("[Delta] Landing result\n\nMerged\nmain abc1234 CI passed\n\nUpdated the **notes**.");

  const failed = remoteMessageEntry({
    tag: "land_result",
    id: "failed",
    author: { name: null, userId: null },
    text: "Merge Failed\nThe branch moved.",
    metadata: [],
  });
  expect(plainLines(render(failed, "toolErrorBg"))).toEqual(["   Merge Failed · Delta", "   The branch moved."]);
});

test("remote tools use Pi's numbered diff and expandable output without changing model context", () => {
  initTheme("dark", false);
  const patch = "@@ -4,1 +7,1 @@\n-before\n+after";
  const output = Array.from({ length: 12 }, (_, index) => `Output ${index + 1}`).join("\n");
  const tool = remoteMessageEntry({
    tag: "tool_output",
    id: "tool",
    author: { name: "Ada", userId: "user-ada" },
    kind: "tool_call",
    title: "Edit",
    status: "completed",
    blocks: [
      { tag: "diff", text: patch },
      { tag: "text", text: output },
    ],
  });
  const keyHint = vi.fn(() => "ctrl+o to expand");
  const component = new CustomMessageComponent(
    { ...tool, role: "custom", timestamp: 0 },
    (message, options, theme) => renderRemoteMessage(message, { ...options, keyHint }, theme),
    undefined,
    2,
  );
  const preview = plainLines(component.render(80));
  expect(preview[0]).toBe("   Edit · Ada");
  expect(preview).toContain("   -4 before");
  expect(preview).toContain("   +7 after");
  expect(preview.at(-1)).toContain("to expand");
  expect(preview).not.toContain("   Output 12");
  expect(plainLines(component.render(80))).toEqual(preview);
  expect(keyHint).toHaveBeenCalledTimes(1);
  expect(component.render(40).every((line) => visibleWidth(line) <= 40)).toBe(true);
  expect(keyHint).toHaveBeenCalledTimes(2);
  component.invalidate();
  component.render(40);
  expect(keyHint).toHaveBeenCalledTimes(3);
  component.setExpanded(true);
  expect(plainLines(component.render(80))).toContain("   Output 12");
  expect(tool.content).toBe(`[Delta] Tool: Edit (completed) (Ada)\n\n${patch}\n\n${output}`);
});

function notice(kind: "external_edits" | "agent_note", text: string) {
  return remoteMessageEntry({
    tag: "transcript_item",
    id: "notice",
    author: { name: "model", userId: null },
    kind,
    label: kind === "agent_note" ? 'Message from "Review"' : "External edits",
    text,
  });
}

function render(
  entry: Omit<ReturnType<typeof remoteMessageEntry>, "details"> & { details: unknown },
  width: number,
  expanded = false,
) {
  const component = new CustomMessageComponent(
    { ...entry, role: "custom", timestamp: 0 },
    renderRemoteMessage,
    undefined,
    2,
  );
  component.setExpanded(expanded);
  return plainLines(component.render(width));
}

function plainLines(lines: readonly string[]): string[] {
  return lines
    .map(stripVTControlCharacters)
    .map((line) => line.trimEnd())
    .filter(Boolean);
}

describe("Delta Pi status bar and failure copy", () => {
  test("pins audience after Delta and avoids flicker across backoff and retry", () => {
    const session = new Thread({ now: () => 1_000 });
    expect(renderStatusBar(session.state, plainTheme)).toBeUndefined();

    const [create1] = session.step({ tag: "share", producerId: producerId("p1"), publication: orgPub }).effects;
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["◌ Delta · Acme · Starting sync"]);
    if (create1?.tag !== "create_thread") throw new Error("expected create_thread");

    const [timer1] = session.step({
      tag: "create_thread_result",
      opId: create1.opId,
      result: { ok: false, error: { code: "app_unavailable", retryable: true, reason: "restarting" } },
    }).effects;
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["◌ Delta · Acme · Waiting for Delta"]);
    if (timer1?.tag !== "schedule_timer") throw new Error("expected schedule_timer");

    // Firing the backoff timer starts another create attempt without flickering back to Starting sync.
    const [create2] = session.step(timer1.event).effects;
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["◌ Delta · Acme · Waiting for Delta"]);
    if (create2?.tag !== "create_thread") throw new Error("expected retry create_thread");

    const [record1] = session.step({
      tag: "create_thread_result",
      opId: create2.opId,
      result: { ok: true, value: threadId("t1") },
    }).effects;
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["● Delta · Acme · Syncing (conversation)"]);
    if (record1?.tag !== "record_messages") throw new Error("expected record_messages");

    const [recordTimer] = session.step({
      tag: "record_messages_result",
      opId: record1.opId,
      cursor: { entryId: null, sequence: 1 },
      needsAnotherPass: false,
      result: { ok: false, error: { code: "remote", retryable: true, reason: "offline" } },
    }).effects;
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["◌ Delta · Acme · Can't reach Delta, retrying"]);
    if (recordTimer?.tag !== "schedule_timer") throw new Error("expected schedule_timer");

    // Retrying a failed append stays on the transient label until it succeeds.
    const [record2] = session.step(recordTimer.event).effects;
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["◌ Delta · Acme · Can't reach Delta, retrying"]);
    if (record2?.tag !== "record_messages") throw new Error("expected record_messages");

    session.step({
      tag: "record_messages_result",
      opId: record2.opId,
      cursor: { entryId: null, sequence: 1 },
      needsAnotherPass: false,
      result: { ok: true, value: undefined },
    });
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["● Delta · Acme · Syncing (conversation)"]);

    session.step({ tag: "pause" });
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["○ Delta · Acme · Paused"]);
  });

  test("shows 2-line error status bar on permanent share or sync failure and recovers on /delta-resume", () => {
    const session = new Thread({ now: () => 0 });
    const [create] = session.step({ tag: "share", producerId: producerId("p1"), publication: privatePub }).effects;
    if (create?.tag !== "create_thread") throw new Error("expected create_thread");

    const shareFailed = session.step({
      tag: "create_thread_result",
      opId: create.opId,
      result: { ok: false, error: { code: "authentication_required", retryable: false, reason: "signed out" } },
    });
    expect(renderStatusBar(session.state, plainTheme)).toEqual([
      "✕ Delta · Couldn't share",
      "You're not signed in to Delta. Run /delta-login, then run /delta-share.",
    ]);
    expect(formatNotice(shareFailed.notices[0]!)).toBe(
      "Couldn't share this session. You're not signed in to Delta. Run /delta-login, then run /delta-share.",
    );

    const [create2] = session.step({ tag: "share", producerId: producerId("p1"), publication: unnamedOrgPub }).effects;
    if (create2?.tag !== "create_thread") throw new Error("expected create_thread");
    const [record] = session.step({
      tag: "create_thread_result",
      opId: create2.opId,
      result: { ok: true, value: threadId("t1") },
    }).effects;
    if (record?.tag !== "record_messages") throw new Error("expected record_messages");

    session.step({
      tag: "record_messages_result",
      opId: record.opId,
      cursor: { entryId: null, sequence: 1 },
      needsAnotherPass: false,
      result: { ok: false, error: { code: "incompatible_app", retryable: false, reason: "old app" } },
    });
    expect(renderStatusBar(session.state, plainTheme)).toEqual([
      "✕ Delta · Organization · Stopped syncing",
      "Run /delta-update to update Delta, then run /delta-resume.",
    ]);

    const resumed = session.step({ tag: "resume" });
    expect(resumed.effects.map(({ tag }) => tag)).toEqual(["record_messages"]);
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["● Delta · Organization · Syncing (conversation)"]);
  });

  test.each<{ checkouts: Extract<ReadyMounts, { tag: "checkouts" }>["checkouts"]; status: string }>([
    {
      checkouts: { "/repo": { tag: "waiting", reference: null, attempt: 1 } },
      status: "Starting file sync",
    },
    {
      checkouts: { "/repo": { tag: "opening", reference: null, opId: opId(2), attempt: 1 } },
      status: "Starting file sync",
    },
    {
      checkouts: {
        "/work/delta": { tag: "mounted", reference: worktreeRef("w1"), opId: opId(2) },
        "/work/pi": { tag: "opening", reference: null, opId: opId(3), attempt: 1 },
      },
      status: "Starting pi sync",
    },
    {
      checkouts: { "/repo": { tag: "backoff", reference: null, opId: opId(2), attempt: 1 } },
      status: "Retrying file sync",
    },
    {
      checkouts: {
        "/work/delta": { tag: "mounted", reference: worktreeRef("w1"), opId: opId(2) },
        "/work/pi": { tag: "backoff", reference: null, opId: opId(3), attempt: 1 },
      },
      status: "Retrying pi sync",
    },
    {
      checkouts: { "/repo": { tag: "blocked", reference: null } },
      status: "Files not syncing",
    },
    {
      checkouts: {
        "/work/delta": { tag: "blocked", reference: null },
        "/work/pi": { tag: "blocked", reference: null },
      },
      status: "Files not syncing",
    },
    {
      checkouts: {
        "/work/delta-claude": { tag: "blocked", reference: null },
        "/work/delta": { tag: "mounted", reference: worktreeRef("w1"), opId: opId(2) },
      },
      status: "delta-claude not syncing",
    },
    {
      checkouts: {
        "/work/delta": { tag: "detaching", reference: worktreeRef("w1"), opId: opId(2), attempt: 1 },
        "/work/pi": { tag: "detaching", reference: worktreeRef("w2"), opId: opId(3), attempt: 1 },
      },
      status: "Detaching delta, pi",
    },
    {
      checkouts: {
        "/work/delta": { tag: "detach_backoff", reference: worktreeRef("w1"), opId: opId(2), attempt: 1 },
      },
      status: "Retrying detach of delta",
    },
    {
      checkouts: {
        "/work/delta": { tag: "detach_blocked", reference: worktreeRef("w1") },
      },
      status: "Couldn't detach delta",
    },
  ])("shows $status for checkout progress", ({ checkouts, status }) => {
    const lines = renderStatusBar(
      {
        tag: "active",
        producerId: producerId("p1"),
        thread: {
          tag: "ready",
          threadId: threadId("t1"),
          recording: { tag: "idle" },
          url: null,
          watch: { tag: "live", count: 0, turn: null, opId: opId(1), publication: null, worktrees: null },
          upload: null,
          mounts: { tag: "checkouts", origin: { tag: "root", publication: orgPub }, checkouts },
        },
        cursor: { entryId: null, sequence: 1 },
      },
      plainTheme,
    );
    expect(lines).toEqual([`● Delta · Acme · ${status}`]);
  });

  test.each<{
    mount: ThreadMountState;
    publication: { organizationId: string; visibility: "private" | "organization" } | null;
    worktrees: readonly ReturnType<typeof worktreeRef>[] | null;
    expected: string;
  }>([
    {
      mount: { tag: "mounting", opId: opId(2), attempt: 1 },
      publication: null,
      worktrees: null,
      expected: "● Delta · Starting file sync",
    },
    {
      mount: {
        tag: "mounted",
        opId: opId(2),
        worktrees: [{ reference: worktreeRef("w"), directory: "/repo", name: "repo" }],
      },
      publication: { organizationId: "org_1", visibility: "organization" },
      worktrees: null,
      expected: "● Delta · Organization · Syncing",
    },
    {
      mount: { tag: "mounted", opId: opId(2), worktrees: [] },
      publication: { organizationId: "org_1", visibility: "private" },
      worktrees: [],
      expected: "● Delta · Private · Syncing (conversation)",
    },
    {
      mount: { tag: "backoff", opId: opId(2), attempt: 1 },
      publication: null,
      worktrees: null,
      expected: "● Delta · Retrying file sync",
    },
    {
      mount: { tag: "blocked" },
      publication: null,
      worktrees: null,
      expected: "● Delta · Files not syncing",
    },
  ])("shows $expected for joined thread mount state", ({ mount, publication, worktrees, expected }) => {
    const lines = renderStatusBar(
      {
        tag: "active",
        producerId: producerId("p1"),
        thread: {
          tag: "ready",
          threadId: threadId("t1"),
          recording: { tag: "idle" },
          url: null,
          watch: { tag: "live", count: 0, turn: null, opId: opId(1), publication, worktrees },
          upload: null,
          mounts: { tag: "thread", owner: "owner-1", state: mount, checkouts: {} },
        },
        cursor: { entryId: null, sequence: 1 },
      },
      plainTheme,
    );
    expect(lines).toEqual([expected]);
  });

  test("uses the watched URL without hiding it when uploads fail", () => {
    const session = new Thread({ now: () => 0 });
    const [create] = session.step({ tag: "share", producerId: producerId("p1"), publication: orgPub }).effects;
    if (create?.tag !== "create_thread") throw new Error("expected create_thread");
    const { effects } = session.step({
      tag: "create_thread_result",
      opId: create.opId,
      result: { ok: true, value: threadId("t1") },
    });
    const watch = effects.find((effect) => effect.tag === "watch_thread");
    if (!watch) throw new Error("expected watch");

    const url = "https://delta.dev/join/thread_abc";
    const render = () => renderStatusBar(session.state, plainTheme);
    const syncing = "● Delta · Acme · Syncing (conversation)";
    expect(session.url).toBeNull();

    for (const tag of ["queued", "uploading"] as const) {
      session.step({ tag: "thread_watch_update", opId: watch.opId, update: { tag: "upload", upload: { tag } } });
      expect(render()).toEqual(["● Delta · Acme · Uploading (conversation)"]);
    }

    session.step({ tag: "thread_watch_update", opId: watch.opId, update: { tag: "live" } });
    session.step({
      tag: "thread_watch_update",
      opId: watch.opId,
      update: { tag: "turn", turn: { user: "Ada" } },
    });
    expect(render()).toEqual(["● Delta · Acme · Uploading (conversation) · Ada's turn running"]);
    session.step({ tag: "thread_watch_update", opId: watch.opId, update: { tag: "turn", turn: { user: null } } });
    expect(render()).toEqual(["● Delta · Acme · Uploading (conversation) · Turn running"]);
    session.step({ tag: "thread_watch_update", opId: watch.opId, update: { tag: "turn", turn: null } });

    const urlEvent = { tag: "thread_watch_update", opId: watch.opId, update: { tag: "url", url } } as const;
    expect(session.step(urlEvent).notices).toEqual([]);
    expect(session.threadLink()).toEqual({ ok: true, value: url });
    expect(render()).toEqual([syncing]);

    session.step({
      tag: "thread_watch_update",
      opId: watch.opId,
      update: { tag: "upload", upload: { tag: "failed", error: { code: null, reason: "Upload was refused" } } },
    });
    expect(render()).toEqual(["● Delta · Acme · Upload failed", "Upload was refused"]);
    expect(session.threadLink()).toEqual({ ok: true, value: url });
    session.step({ ...urlEvent, update: { tag: "url", url: null } });
    expect(session.url).toBeNull();
  });

  test("right-aligns Copy link with mouse support and the URL otherwise", async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const url = "https://delta.dev/join/thread_abc";
    const session = new Thread({ now: () => 0 });
    const [create] = session.step({ tag: "share", producerId: producerId("p1"), publication: orgPub }).effects;
    if (create?.tag !== "create_thread") throw new Error("expected create_thread");

    const created = session.step({
      tag: "create_thread_result",
      opId: create.opId,
      result: { ok: true, value: threadId("t1") },
    });
    const watch = created.effects.find((effect) => effect.tag === "watch_thread");
    if (!watch) throw new Error("expected watch_thread");

    session.step({ tag: "thread_watch_update", opId: watch.opId, update: { tag: "url", url } });

    const copied: string[] = [];
    const tui: { mode: "fullscreen" | "regular"; mouseEnabled?: boolean; requestRender(): void } = {
      mode: "fullscreen",
      requestRender() {},
    };
    const bar = createStatusBarComponent(session.state, tui, plainTheme, {
      copyLink: async (link) => {
        copied.push(link);
        return copied.length !== 1;
      },
    });
    const mouse = (type: "press" | "click", x: number, y: number, width: number) =>
      bar.handleMouse!({
        type,
        button: "left",
        x,
        y,
        screenX: x,
        screenY: y,
        width,
        height: y + 1,
        shift: false,
        alt: false,
        ctrl: false,
      });
    const setup = hyperlink(
      "(record live)",
      "https://github.com/zed-industries/delta-plugins/blob/main/pi/README.md#record-subagents-live",
    );
    bar.update(session.state, { pendingAgents: ["scout"], updateAvailable: true });
    expect(bar.render(78)).toEqual([
      ` ● Delta · Acme · Syncing (conversation) · Update available`.padEnd(68) + "Copy link ",
      `   scout syncs on exit ${setup}`,
    ]);
    expect(bar.render(53)).toEqual([
      ` ● Delta · Acme · Syncing (conversation)`.padEnd(43) + "Copy link ",
      `   scout syncs on exit ${setup}`,
    ]);
    bar.update(session.state, { pendingAgents: ["scout", "worker"] });
    expect(bar.render(120)[1]).toContain(`2 subagents sync on exit ${setup}`);
    bar.update(session.state, { retryingAgents: ["scout"] });
    expect(bar.render(120)[0]).toContain("Retrying sync for scout");
    bar.update(session.state, { browsingHistory: true });
    const status = " ● Delta · Acme · Syncing (conversation) · Prompt here to fork";
    expect(bar.render(100)).toEqual([status.padEnd(90) + "Copy link "]);
    for (const width of [100, 48, 24]) {
      const rows = bar.render(width);
      expect(rows.every((line) => visibleWidth(line) <= width)).toBe(true);
      const row = rows.length - 1;
      expect(stripVTControlCharacters(rows[row]!).trimEnd()).toMatch(/Copy link$/);
      expect(mouse("press", width - 5, row, width)?.handled).toBe(true);
      expect(mouse("click", width - 5, row, width)?.handled).toBe(true);
      expect(mouse("click", width - 11, row, width)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(0);
      const feedback = bar.render(width)[row]!.trimEnd();
      expect(feedback).toMatch(copied.length === 1 ? /Copy link$/ : /✓ Copied$/);
      await vi.advanceTimersByTimeAsync(2000);
      expect(bar.render(width)[row]!.trimEnd()).toMatch(/Copy link$/);
    }
    expect(copied).toEqual([url, url, url]);
    tui.mouseEnabled = false;
    expect(bar.render(100)).toEqual([status.padEnd(99 - url.length) + url + " "]);
    tui.mode = "regular";
    delete tui.mouseEnabled;
    expect(bar.render(100)).toEqual([status.padEnd(99 - url.length) + url + " "]);
    expect(mouse("press", 95, 0, 100)).toBeUndefined();
    expect(bar.render(24).every((line) => visibleWidth(line) <= 24)).toBe(true);
  });

  test("offers interactive recovery without telling a subagent to change its audience", () => {
    const auth = { code: "authentication_required", reason: "signed out" };
    expect(formatFailure(auth, "/delta-resume", { subagent: true })).toContain("/delta-login, then run /delta-resume");
    expect(formatFailure(auth, "/delta-resume", { subagent: true, interactive: false })).not.toContain("/delta-");
    expect(
      formatFailure({ code: "organization_not_member", reason: "denied" }, null, { subagent: true }),
    ).not.toContain("/delta-share");
    expect(formatFailure({ code: "missing_lease", reason: "old" }, null, { subagent: true })).toContain(
      "/delta-update",
    );
  });

  test("formats known failure codes without raw codes", () => {
    const codes = [
      "cli_not_found",
      "authentication_required",
      "wrong_account",
      "organization_required",
      "organization_not_member",
      "organization_mismatch",
      "visibility_mismatch",
      "not_visible",
      "not_shared",
      "incompatible_app",
      "invalid_invocation",
      "invalid_record",
      "reload_required",
      "sequence_gap",
      "history_reset",
      "history_missing",
      "session_not_saved",
      "thread_mismatch",
      "unknown_future_code",
      null,
    ];

    for (const code of codes) {
      const error: Failure = { code, reason: "Something went wrong" };
      for (const retry of ["/delta-share", "/delta-resume", "/delta-setup"] as RetryCommand[]) {
        const text = formatFailure(error, retry);
        expect(text.length).toBeGreaterThan(0);
        if (code !== null && code !== "unknown_future_code") {
          expect(text).not.toContain(code);
        }
      }
    }

    expect(formatFailure({ code: "unknown_future_code", reason: "Disk full" }, "/delta-resume")).toBe("Disk full");
  });
});
