import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startDelta } from "./delta.ts";
import type { DeltaHandle, DeltaOrganization } from "./delta.ts";
import { startPi } from "./pi.ts";

describe("Pi + Delta E2E", () => {
  let delta: DeltaHandle;
  let organization: DeltaOrganization;
  let share: string;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    delta = await startDelta();
    organization = delta.currentOrganization();
    share = `/delta-share ${organization.id} organization`;
  });

  afterAll(async () => {
    await delta?.stop();
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("backfills Pi history on share and records new turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);

    const pi = await startPi({ dir, env: delta.env });

    try {
      const { sessionId } = await pi.client.getState();
      expect(pi.widget()).toBeUndefined();

      await pi.client.promptAndWait("before sharing");
      await pi.promptWithSelections("/delta-share", [`Use ${organization.name}`, "Cancel"]);
      expect(delta.listThreads().some((thread) => thread.external_id === sessionId)).toBe(false);

      await pi.promptWithSelections("/delta-share", [`Use ${organization.name}`, `Members of ${organization.name}`]);
      await pi.waitForWidget([`● Delta · ${organization.name} · Syncing`]);
      expect(pi.widgetPlacement()).toBe("aboveEditor");

      const matching = delta.listThreads().filter((thread) => thread.external_id === sessionId);
      expect(matching).toHaveLength(1);

      const threadId = matching[0]!.id;
      const status = threadStatus(delta, threadId, sessionId);

      expect(status.thread_id).toBe(threadId);
      expect(status.producer?.source).toBe("pi");
      expect(status.producer?.external_id).toBe(sessionId);
      expect(status.upload?.organization_id).toBe(organization.id);

      await pi.client.promptAndWait("hello");
      expect(await pi.client.getLastAssistantText()).toBe("Echo: hello");
      const expected = ["before sharing", "Echo: before sharing", "hello", "Echo: hello"];
      await waitUntil(
        () => transcript(delta, threadId).length >= expected.length,
        "backfilled and live messages in Delta",
      );
      expect(transcript(delta, threadId)).toEqual(expected);

      await expectPublication(delta, threadId, sessionId, "organization");
    } finally {
      await pi.stop();
    }
  });

  it("records when the user chooses Just me in /delta-share", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);
    const pi = await startPi({ dir, env: delta.env });

    try {
      const { sessionId } = await pi.client.getState();
      await pi.promptWithSelections("/delta-share", [`Use ${organization.name}`, "Just me"]);
      await pi.waitForWidget(["● Delta · Private · Syncing"]);

      const thread = delta.listThreads().find((entry) => entry.external_id === sessionId)!;
      expect(threadStatus(delta, thread.id, sessionId).upload?.organization_id).toBe(organization.id);
      await pi.client.promptAndWait("just me");
      await waitUntil(() => transcript(delta, thread.id).length === 2, "privately recorded messages");
      expect(transcript(delta, thread.id)).toEqual(["just me", "Echo: just me"]);

      await expectPublication(delta, thread.id, sessionId, "private");
    } finally {
      await pi.stop();
    }
  });

  it("does not record while paused and reconciles paused messages on resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);

    const pi = await startPi({ dir, env: delta.env });

    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await pi.waitForWidget(["● Delta · Organization · Syncing"]);
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;

      await pi.client.prompt("/delta-pause");
      await pi.waitForWidget(["○ Delta · Organization · Paused"]);
      expect(pi.notices()).toContain("Delta · Syncing paused. Run /delta-resume when you want to continue.");
      await pi.client.promptAndWait("while paused");
      expect(transcript(delta, threadId)).toEqual([]);

      await pi.client.prompt("/delta-resume");
      await pi.waitForWidget(["● Delta · Organization · Syncing"]);
      await waitUntil(() => transcript(delta, threadId).length >= 2, "paused messages in Delta");
      expect(transcript(delta, threadId)).toEqual(["while paused", "Echo: while paused"]);
    } finally {
      await pi.stop();
    }
  });

  it("cancels an in-flight create on /delta-pause and creates the thread on /delta-resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);

    const pidFile = join(dir, "first-create.pid");
    const wrapper = writeStallOnceWrapper(dir, pidFile, delta.env.DELTA_CLI!);
    const pi = await startPi({ dir, env: { ...delta.env, DELTA_CLI: wrapper } });

    try {
      const { sessionId } = await pi.client.getState();

      await pi.client.prompt(share);
      await pi.waitForWidget(["◌ Delta · Organization · Connecting"]);
      await waitUntil(() => existsSync(pidFile), "stalled delta wrapper to start");

      const stalledPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(isProcessAlive(stalledPid)).toBe(true);

      await pi.client.promptAndWait("while connecting");
      expect(await pi.client.getLastAssistantText()).toBe("Echo: while connecting");

      await pi.client.prompt("/delta-pause");
      await pi.waitForWidget(["○ Delta · Organization · Paused"]);
      await waitUntil(() => !isProcessAlive(stalledPid), "in-flight delta process to be aborted on pause");

      await pi.client.prompt("/delta-resume");
      await pi.waitForWidget(["● Delta · Organization · Syncing"]);

      expect(delta.listThreads().filter((thread) => thread.external_id === sessionId)).toHaveLength(1);
    } finally {
      await pi.stop();
    }
  });

  it("restores and resumes an accepted binding without creating or querying the thread again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);

    const first = await startPi({ dir, env: delta.env });
    let sessionId: string;
    let sessionFile: string;

    try {
      const state = await first.client.getState();
      sessionId = state.sessionId;
      sessionFile = state.sessionFile!;
      expect(sessionFile).toBeTruthy();

      await first.client.promptAndWait("hi");
      await first.client.prompt(share);
      await first.waitForWidget(["● Delta · Organization · Syncing"]);
    } finally {
      await first.stop();
    }

    const localCli = join(dir, "delta-local-recording");
    writeFileSync(
      localCli,
      `#!/bin/sh
case "$2:$3" in thread:create|thread:status) exit 1 ;; esac
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );
    const env = { ...delta.env, DELTA_CLI: localCli };

    const second = await startPi({ dir, env, sessionFile });
    try {
      expect((await second.client.getState()).sessionId).toBe(sessionId);
      await second.waitForWidget(["● Delta · Organization · Syncing"]);

      expect(delta.listThreads().filter((thread) => thread.external_id === sessionId)).toHaveLength(1);

      await second.client.prompt("/delta-pause");
      await second.waitForWidget(["○ Delta · Organization · Paused"]);
    } finally {
      await second.stop();
    }

    const third = await startPi({ dir, env, sessionFile });
    try {
      expect((await third.client.getState()).sessionId).toBe(sessionId);
      await third.waitForWidget(["○ Delta · Organization · Paused"]);

      await third.client.prompt("/delta-resume");
      await third.waitForWidget(["● Delta · Organization · Syncing"]);
      await third.client.promptAndWait("after restart");
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      await waitUntil(() => transcript(delta, threadId).length === 4, "messages in the original thread");
      expect(transcript(delta, threadId)).toEqual(["hi", "Echo: hi", "after restart", "Echo: after restart"]);
    } finally {
      await third.stop();
    }
  });

  it("recovers an interrupted thread creation after a Pi restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);

    const pidFile = join(dir, "first-create.pid");
    const wrapper = writeStallOnceWrapper(dir, pidFile, delta.env.DELTA_CLI!);

    const first = await startPi({ dir, env: { ...delta.env, DELTA_CLI: wrapper } });
    let sessionId: string;
    let sessionFile: string;

    try {
      const state = await first.client.getState();
      sessionId = state.sessionId;
      sessionFile = state.sessionFile!;

      await first.client.promptAndWait("hi");
      await first.client.prompt(share);
      await first.waitForWidget(["◌ Delta · Organization · Connecting"]);
      await waitUntil(() => existsSync(pidFile), "stalled delta wrapper to start");
    } finally {
      await first.stop();
    }

    const second = await startPi({ dir, env: delta.env, sessionFile });
    try {
      expect((await second.client.getState()).sessionId).toBe(sessionId);
      await second.waitForWidget(["● Delta · Organization · Syncing"]);

      expect(delta.listThreads().filter((thread) => thread.external_id === sessionId)).toHaveLength(1);
    } finally {
      await second.stop();
    }
  });

  it.each(["manual", "private", "organization"] as const)(
    "/delta-setup applies %s to the next session",
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
      tempDirs.push(dir);
      const repo = makeCheckout(dir);
      mkdirSync(join(repo, ".delta"));
      writeFileSync(
        join(repo, ".delta", "settings.json"),
        JSON.stringify({
          threads: { mode: "invalid", organization: organization.id, extra: "keep" },
        }),
      );

      const pi = await startPi({ dir: repo, env: delta.env });
      try {
        const { sessionId: setupSession } = await pi.client.getState();
        const labels = {
          manual: "Do nothing unless I run /delta-share",
          private: "Save them privately",
          organization: `Share them with ${organization.name}`,
        };
        await pi.promptWithSelections("/delta-setup", [`Use ${organization.name}`, labels[mode]]);
        const settings: unknown = JSON.parse(readFileSync(join(repo, ".delta", "settings.json"), "utf8"));
        expect(settings).toEqual({ threads: { mode, organization: organization.id, extra: "keep" } });
        expect(delta.listThreads().some((thread) => thread.external_id === setupSession)).toBe(false);

        expect(await pi.client.newSession()).toEqual({ cancelled: false });
        const { sessionId } = await pi.client.getState();
        expect(sessionId).not.toBe(setupSession);

        await pi.client.promptAndWait("new session");
        if (mode === "manual") {
          expect(pi.widget()).toBeUndefined();
          expect(delta.listThreads().some((thread) => thread.external_id === sessionId)).toBe(false);
          return;
        }

        const expectedAudience = mode === "private" ? "Private" : "Organization";
        await pi.waitForWidget([`● Delta · ${expectedAudience} · Syncing chat and files`]);
        const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
        const status = threadStatus(delta, threadId, sessionId);
        expect(status.upload?.organization_id).toBe(organization.id);
        expect(status.worktrees.items).toHaveLength(1);

        await waitUntil(() => transcript(delta, threadId).length === 2, "automatic recording in Delta");
        await expectPublication(delta, threadId, sessionId, mode);
      } finally {
        await pi.stop();
      }
    },
  );

  it("announces the thread link once, exposes it via /delta-link, and preserves it across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);

    const publishedUrl = "https://delta.dev/join/thread_e2e_link";
    const statusUrlWrapper = join(dir, "delta-with-url");
    writeFileSync(
      statusUrlWrapper,
      `#!/bin/sh
if [ "$2" = "thread" ] && [ "$3" = "status" ]; then
  out=$(${shellQuote(delta.env.DELTA_CLI!)} "$@") || exit $?
  node -e 'const d = JSON.parse(process.argv[1]); d.url = process.argv[2]; console.log(JSON.stringify(d));' "$out" ${shellQuote(publishedUrl)}
  exit 0
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );
    const env = { ...delta.env, DELTA_CLI: statusUrlWrapper };

    const first = await startPi({ dir, env });
    let sessionId: string;
    let sessionFile: string;
    try {
      const state = await first.client.getState();
      sessionId = state.sessionId;
      sessionFile = state.sessionFile!;

      await first.client.promptAndWait("hi");
      await first.client.prompt("/delta-link");
      await waitUntil(
        () => first.notices().includes("Delta · This session isn't syncing to Delta yet. Run /delta-share to start."),
        "unbound /delta-link notice",
      );

      await first.client.prompt(share);
      await first.waitForWidget([`● Delta · Organization · Syncing · ${publishedUrl}`]);
      const linkNotice = `Delta · Syncing to ${publishedUrl}`;
      await waitUntil(() => first.notices().includes(linkNotice), "initial link notice");
      expect(first.notices().filter((notice) => notice === linkNotice)).toHaveLength(1);

      await first.client.prompt("/delta-link");
      await waitUntil(
        () =>
          first
            .notices()
            .some((notice) => notice.includes(publishedUrl) && notice !== `Delta · Syncing to ${publishedUrl}`),
        "/delta-link notice with URL",
      );
    } finally {
      await first.stop();
    }

    const second = await startPi({ dir, env, sessionFile });
    try {
      expect((await second.client.getState()).sessionId).toBe(sessionId);
      await second.waitForWidget([`● Delta · Organization · Syncing · ${publishedUrl}`]);
      expect(second.notices()).not.toContain(`Delta · Syncing to ${publishedUrl}`);
    } finally {
      await second.stop();
    }
  });

  it("shows a 2-line error widget on permanent share failure without blocking prompts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);

    const pi = await startPi({ dir, env: { ...delta.env, DELTA_CLI: join(dir, "missing-delta") } });
    try {
      await pi.client.prompt(share);
      await pi.waitForWidget([
        "✕ Delta · Couldn't share",
        "The Delta CLI isn't installed or isn't on your PATH. Install it from https://delta.dev, then run /delta-share.",
      ]);
      expect(pi.notices()).toContain(
        "Delta · Couldn't share this session. The Delta CLI isn't installed or isn't on your PATH. Install it from https://delta.dev, then run /delta-share.",
      );

      await pi.client.promptAndWait("still works");
      expect(await pi.client.getLastAssistantText()).toBe("Echo: still works");
    } finally {
      await pi.stop();
    }
  });

  it("records thinking, tool calls, edit diffs, images, and session title in Delta", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "pixel.png"), Buffer.from(TINY_PNG_BASE64, "base64"));

    const pi = await startPi({ dir, env: delta.env });
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await pi.waitForWidget(["● Delta · Organization · Syncing"]);
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;

      await pi.client.promptAndWait("run tool workflow");
      expect(await pi.client.getLastAssistantText()).toBe("Workflow complete.");
      expect(readFileSync(join(dir, "note.txt"), "utf8")).toBe("after\n");

      await pi.client.setSessionName("Tool workflow session");

      await waitUntil(() => {
        const shown = fullThread(delta, threadId);
        return shown.name === "Tool workflow session" && shown.buffer.includes("Workflow complete.");
      }, "full tool workflow transcript and title in Delta");

      const shown = fullThread(delta, threadId);
      expect(normalizeFullThread(shown, dir, threadId)).toEqual(TOOL_WORKFLOW_TRANSCRIPT);
    } finally {
      await pi.stop();
    }
  });

  it("recovers a mid-batch append interrupted by Pi exiting and resumes cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "pixel.png"), Buffer.from(TINY_PNG_BASE64, "base64"));

    const markerFile = join(dir, "partial-append.done");
    const wrapper = writePartialAppendWrapper(dir, markerFile, 3, delta.env.DELTA_CLI!);

    const first = await startPi({ dir, env: { ...delta.env, DELTA_CLI: wrapper } });
    let sessionId: string;
    let sessionFile: string;
    let threadId: string;

    try {
      const state = await first.client.getState();
      sessionId = state.sessionId;
      sessionFile = state.sessionFile!;

      await first.client.promptAndWait("run tool workflow");
      await first.client.prompt(share);
      await waitUntil(() => existsSync(markerFile), "partial batch to persist in Delta before Pi exits");

      threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
    } finally {
      await first.stop();
    }

    // Real Delta persisted only the first 3 records (mid-entry) and Pi exited without saving receipts.
    expect(threadStatus(delta, threadId, sessionId).producer?.next_sequence).toBe(4);
    expect(fullThread(delta, threadId).buffer).not.toContain("Workflow complete.");

    const second = await startPi({ dir, env: delta.env, sessionFile });
    try {
      expect((await second.client.getState()).sessionId).toBe(sessionId);
      await second.waitForWidget(["● Delta · Organization · Syncing"]);
      await waitUntil(
        () => threadStatus(delta, threadId, sessionId).producer?.next_sequence === 13,
        "resumed Pi session to finish replaying and syncing interrupted batch",
      );

      await second.client.setSessionName("Tool workflow session");
      await waitUntil(
        () => fullThread(delta, threadId).name === "Tool workflow session",
        "session title after recovery",
      );

      expect(normalizeFullThread(fullThread(delta, threadId), dir, threadId)).toEqual(TOOL_WORKFLOW_TRANSCRIPT);

      await second.client.promptAndWait("after recovery");
      await waitUntil(() => transcript(delta, threadId).includes("Echo: after recovery"), "post-recovery turn");
    } finally {
      await second.stop();
    }
  });

  it("syncs the current checkout and an added checkout, recovering their mounts independently", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "delta-pi-checkout-")));
    tempDirs.push(dir);
    const repo = makeCheckout(dir);
    const additional = makeCheckout(dir, "additional repo");
    mkdirSync(join(additional, "subdir"));
    const mountPid = join(dir, "repo.pid");
    const additionalPid = join(dir, "additional repo.pid");
    const wrapper = join(dir, "delta-wrapper.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$2:$3" = "worktree:mount" ]; then
  printf '%s\\n' "$$" > ${shellQuote(dir)}/"$(basename "$5")".pid
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );

    const pi = await startPi({ dir: repo, env: { ...delta.env, DELTA_CLI: wrapper } });
    const syncing = ["● Delta · Organization · Syncing chat and files"];
    let sessionFile: string;
    let reference: string;
    let references: string[];
    let threadId: string;
    let sessionId: string;
    try {
      const state = await pi.client.getState();
      sessionId = state.sessionId;
      sessionFile = state.sessionFile!;
      await pi.client.prompt(share);
      await pi.waitForWidget(syncing);
      threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      const items = threadStatus(delta, threadId, sessionId).worktrees.items;
      expect(items).toHaveLength(1);
      reference = items![0]!.reference;

      await pi.client.prompt("/delta-attach");
      await waitUntil(
        () => pi.notices().includes("Delta · Usage: /delta-attach <path>"),
        "bare /delta-attach to show usage",
      );
      await pi.client.prompt("/delta-attach ../additional repo");
      await waitUntil(
        () => threadStatus(delta, threadId, sessionId).worktrees.items?.length === 2,
        "the additional checkout to join the same thread",
      );
      await pi.waitForWidget(syncing);
      references = threadStatus(delta, threadId, sessionId).worktrees.items!.map(({ reference }) => reference);
      expect(references).toContain(reference);
      const secondPid = Number(readFileSync(additionalPid, "utf8"));

      await pi.client.prompt("/delta-attach ../additional repo/subdir");
      await waitUntil(
        () => pi.notices().some((notice) => notice.includes("This checkout is already syncing")),
        "a subdirectory to resolve to the already synced checkout",
      );

      const firstPid = Number(readFileSync(mountPid, "utf8"));
      process.kill(firstPid, "SIGTERM");
      await waitUntil(
        () => Number(readFileSync(mountPid, "utf8")) !== firstPid,
        "Pi to restore the checkout without a new prompt",
      );
      await pi.waitForWidget(syncing);
      expect(Number(readFileSync(additionalPid, "utf8"))).toBe(secondPid);
      expect(isProcessAlive(secondPid)).toBe(true);

      const mirror = join(dir, "mirror");
      const reader = spawn(delta.env.DELTA_CLI!, ["--json", "worktree", "mount", reference, mirror], {
        env: { ...process.env, ...delta.env },
        stdio: ["ignore", "ignore", "inherit"],
      });
      const closed = once(reader, "close");
      try {
        const note = join(mirror, "note.txt");
        await waitUntil(() => existsSync(note), "Delta to materialize the worktree");
        writeFileSync(join(repo, "note.txt"), "a live uncommitted edit\n");
        await waitUntil(() => readFileSync(note, "utf8") === "a live uncommitted edit\n", "a checkout edit in Delta");
      } finally {
        reader.kill();
        await closed;
      }

      await pi.client.promptAndWait("files are syncing");
      const activePid = Number(readFileSync(mountPid, "utf8"));
      await pi.client.prompt("/delta-pause");
      await pi.waitForWidget(["○ Delta · Organization · Paused"]);
      await waitUntil(
        () => !isProcessAlive(activePid) && !isProcessAlive(secondPid),
        "Pi to release both checkout mounts on pause",
      );
      expect(readFileSync(join(repo, "note.txt"), "utf8")).toBe("a live uncommitted edit\n");
    } finally {
      await pi.stop();
    }

    const resumed = await startPi({ dir: repo, env: delta.env, sessionFile });
    try {
      await resumed.waitForWidget(["○ Delta · Organization · Paused"]);
      await resumed.client.prompt("/delta-resume");
      await resumed.waitForWidget(syncing);
      expect(threadStatus(delta, threadId, sessionId).worktrees.items?.map((item) => item.reference)).toEqual(
        references,
      );
    } finally {
      await resumed.stop();
    }
  });

  it("refuses a checkout with a different organization without stopping chat sync", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-policy-"));
    tempDirs.push(dir);
    const repo = makeCheckout(dir);
    mkdirSync(join(repo, ".delta"));
    writeFileSync(
      join(repo, ".delta", "settings.json"),
      JSON.stringify({
        threads: { mode: "manual", organization: "org_00000000000000000000000001" },
      }),
    );

    const pi = await startPi({ dir: repo, env: delta.env });
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await pi.waitForWidget(["● Delta · Organization · Syncing · Checkout not syncing"]);
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      expect(pi.notices().some((notice) => notice.includes("names a different Delta organization"))).toBe(true);
      expect(threadStatus(delta, threadId, sessionId).worktrees.items).toEqual([]);

      await pi.client.promptAndWait("chat still syncs");
      await waitUntil(() => transcript(delta, threadId).length === 2, "chat recorded without attaching the checkout");
      expect(transcript(delta, threadId)).toEqual(["chat still syncs", "Echo: chat still syncs"]);
    } finally {
      await pi.stop();
    }
  });
});

function makeCheckout(dir: string, name = "repo"): string {
  const repo = join(dir, name);
  mkdirSync(repo);
  writeFileSync(join(repo, "note.txt"), "initial content\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  git("add", "note.txt");
  git("-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", "commit", "-qm", "Initial");
  git("remote", "add", "origin", `https://github.com/delta-pi-test/${basename(dir)}-${name.replaceAll(" ", "-")}.git`);
  return repo;
}

const TOOL_WORKFLOW_TRANSCRIPT: unknown = JSON.parse(
  readFileSync(new URL("./fixtures/tool-workflow.json", import.meta.url), "utf8"),
);

// 1x1 transparent PNG.
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

type ByteRange = { start_byte: number; end_byte: number };

type FullThreadOutput = {
  id: string;
  name: string;
  buffer: string;
  messages: ByteRange[];
  transcript_sections: ByteRange[];
};

function fullThread(delta: DeltaHandle, threadId: string): FullThreadOutput {
  const threads = delta.runJson(["thread", "show", "--format", "full", threadId]) as FullThreadOutput[];
  return threads[0]!;
}

function normalizeFullThread(shown: FullThreadOutput, dir: string, threadId: string): FullThreadOutput {
  const realDir = realpathSync(dir);
  const paths = realDir === dir ? [dir] : [realDir, dir];
  const replaceDir = (text: string): string => paths.reduce((acc, path) => acc.replaceAll(path, "<dir>"), text);

  const rawBuffer = Buffer.from(shown.buffer, "utf8");
  const adjustOffset = (byteOffset: number): number => {
    const prefix = rawBuffer.subarray(0, byteOffset).toString("utf8");
    return Buffer.byteLength(replaceDir(prefix), "utf8");
  };
  const adjustRange = (range: ByteRange): ByteRange => ({
    ...range,
    start_byte: adjustOffset(range.start_byte),
    end_byte: adjustOffset(range.end_byte),
  });

  return {
    ...shown,
    id: shown.id === threadId ? "<threadId>" : shown.id,
    buffer: replaceDir(shown.buffer),
    messages: shown.messages.map(adjustRange),
    transcript_sections: shown.transcript_sections.map(adjustRange),
  };
}

async function expectPublication(
  delta: DeltaHandle,
  threadId: string,
  sessionId: string,
  visibility: "private" | "organization",
): Promise<void> {
  if (process.env.DELTA_REMOTE_URL === undefined) return;

  await waitUntil(() => threadStatus(delta, threadId, sessionId).upload?.state === "uploaded", "publication in Delta");
  const published = threadStatus(delta, threadId, sessionId);
  expect(published.visibility).toBe(visibility);
  expect(published.url).toBeTruthy();
}

function threadStatus(delta: DeltaHandle, threadId: string, sessionId: string) {
  return delta.runJson(["thread", "status", threadId, "--source", "pi", "--external-id", sessionId]) as {
    thread_id: string;
    producer: { source: string; external_id: string; next_sequence: number } | null;
    worktrees: { items?: { reference: string }[] };
    upload: { organization_id: string; state: string } | null;
    visibility: string | null;
    url: string | null;
  };
}

function transcript(delta: DeltaHandle, threadId: string): string[] {
  const threads = delta.runJson(["thread", "show", "--format", "prose", threadId]) as { prose: { text: string }[] }[];
  return threads[0]!.prose.map(({ text }) => text.replace(/\n$/, ""));
}

function writePartialAppendWrapper(dir: string, markerFile: string, keepLines: number, realDelta: string): string {
  const wrapperPath = join(dir, "delta-partial-append.sh");
  const script = `#!/bin/sh
if [ "$2" = "thread" ] && [ "$3" = "append" ] && [ ! -f ${shellQuote(markerFile)} ]; then
  awk 'NR <= ${keepLines}' | ${shellQuote(realDelta)} "$@" >/dev/null || exit $?
  : > ${shellQuote(markerFile)}
  exec sleep 30
fi
exec ${shellQuote(realDelta)} "$@"
`;
  writeFileSync(wrapperPath, script, { mode: 0o755 });
  return wrapperPath;
}

function writeStallOnceWrapper(dir: string, pidFile: string, realDelta: string): string {
  const wrapperPath = join(dir, "delta-wrapper.sh");
  const script = `#!/bin/sh
if [ ! -f ${shellQuote(pidFile)} ]; then
  echo $$ > ${shellQuote(pidFile)}
  exec sleep 30
fi
exec ${shellQuote(realDelta)} "$@"
`;
  writeFileSync(wrapperPath, script, { mode: 0o755 });
  chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate: () => boolean, description: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${description}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
