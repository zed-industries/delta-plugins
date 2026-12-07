import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      expect(pi.status()).toBeUndefined();

      await pi.client.promptAndWait("before sharing");
      await pi.promptWithSelections("/delta-share", [`Use ${organization.name}`, "Cancel"]);
      expect(delta.listThreads().some((thread) => thread.external_id === sessionId)).toBe(false);

      await pi.promptWithSelections("/delta-share", [`Use ${organization.name}`, `Members of ${organization.name}`]);
      await pi.waitForStatus("Delta: recording");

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
      await pi.waitForStatus("Delta: recording");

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
      await pi.waitForStatus("Delta: recording");
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;

      await pi.client.prompt("/delta-pause");
      await pi.waitForStatus("Delta: paused");
      await pi.client.promptAndWait("while paused");
      expect(transcript(delta, threadId)).toEqual([]);

      await pi.client.prompt("/delta-resume");
      await pi.waitForStatus("Delta: recording");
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
      await pi.waitForStatus("Delta: connecting...");
      await waitUntil(() => existsSync(pidFile), "stalled delta wrapper to start");

      const stalledPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(isProcessAlive(stalledPid)).toBe(true);

      await pi.client.promptAndWait("while connecting");
      expect(await pi.client.getLastAssistantText()).toBe("Echo: while connecting");

      await pi.client.prompt("/delta-pause");
      await pi.waitForStatus("Delta: paused");
      await waitUntil(() => !isProcessAlive(stalledPid), "in-flight delta process to be aborted on pause");

      await pi.client.prompt("/delta-resume");
      await pi.waitForStatus("Delta: recording");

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
      await first.waitForStatus("Delta: recording");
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
      await second.waitForStatus("Delta: recording");

      expect(delta.listThreads().filter((thread) => thread.external_id === sessionId)).toHaveLength(1);

      await second.client.prompt("/delta-pause");
      await second.waitForStatus("Delta: paused");
    } finally {
      await second.stop();
    }

    const third = await startPi({ dir, env, sessionFile });
    try {
      expect((await third.client.getState()).sessionId).toBe(sessionId);
      await third.waitForStatus("Delta: paused");

      await third.client.prompt("/delta-resume");
      await third.waitForStatus("Delta: recording");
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
      await first.waitForStatus("Delta: connecting...");
      await waitUntil(() => existsSync(pidFile), "stalled delta wrapper to start");
    } finally {
      await first.stop();
    }

    const second = await startPi({ dir, env: delta.env, sessionFile });
    try {
      expect((await second.client.getState()).sessionId).toBe(sessionId);
      await second.waitForStatus("Delta: recording");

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
      execFileSync("git", ["init", "-q", dir]);
      mkdirSync(join(dir, ".delta"));
      writeFileSync(
        join(dir, ".delta", "settings.json"),
        JSON.stringify({
          threads: { mode: "invalid", organization: organization.id, extra: "keep" },
        }),
      );

      const pi = await startPi({ dir, env: delta.env });
      try {
        const { sessionId: setupSession } = await pi.client.getState();
        const labels = {
          manual: "Do nothing unless I run /delta-share",
          private: "Save them privately",
          organization: `Share them with ${organization.name}`,
        };
        await pi.promptWithSelections("/delta-setup", [`Use ${organization.name}`, labels[mode]]);
        const settings: unknown = JSON.parse(readFileSync(join(dir, ".delta", "settings.json"), "utf8"));
        expect(settings).toEqual({ threads: { mode, organization: organization.id, extra: "keep" } });
        expect(delta.listThreads().some((thread) => thread.external_id === setupSession)).toBe(false);

        expect(await pi.client.newSession()).toEqual({ cancelled: false });
        const { sessionId } = await pi.client.getState();
        expect(sessionId).not.toBe(setupSession);

        await pi.client.promptAndWait("new session");
        if (mode === "manual") {
          expect(pi.status()).toBeUndefined();
          expect(delta.listThreads().some((thread) => thread.external_id === sessionId)).toBe(false);
          return;
        }

        await pi.waitForStatus("Delta: recording");
        const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
        expect(threadStatus(delta, threadId, sessionId).upload?.organization_id).toBe(organization.id);

        await waitUntil(() => transcript(delta, threadId).length === 2, "automatic recording in Delta");
        await expectPublication(delta, threadId, sessionId, mode);
      } finally {
        await pi.stop();
      }
    },
  );
});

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
    producer: { source: string; external_id: string } | null;
    upload: { organization_id: string; state: string } | null;
    visibility: string | null;
    url: string | null;
  };
}

function transcript(delta: DeltaHandle, threadId: string): string[] {
  const threads = delta.runJson(["thread", "show", "--format", "prose", threadId]) as { prose: { text: string }[] }[];
  return threads[0]!.prose.map(({ text }) => text.replace(/\n$/, ""));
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
