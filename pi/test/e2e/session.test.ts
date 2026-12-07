import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startDelta } from "./delta.ts";
import type { DeltaHandle } from "./delta.ts";
import { startPi } from "./pi.ts";

describe("Pi + Delta E2E", () => {
  let delta: DeltaHandle;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    delta = await startDelta();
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
      await pi.client.prompt("/delta-share");
      await pi.waitForStatus("Delta: org");

      const matching = delta.listThreads().filter((thread) => thread.external_id === sessionId);
      expect(matching).toHaveLength(1);

      const threadId = matching[0]!.id;
      const status = delta.runJson(["thread", "status", threadId, "--source", "pi", "--external-id", sessionId]) as {
        thread_id: string;
        producer: { source: string; external_id: string } | null;
      };

      expect(status.thread_id).toBe(threadId);
      expect(status.producer?.source).toBe("pi");
      expect(status.producer?.external_id).toBe(sessionId);

      await pi.client.promptAndWait("hello");
      expect(await pi.client.getLastAssistantText()).toBe("Echo: hello");
      const expected = ["before sharing", "Echo: before sharing", "hello", "Echo: hello"];
      await waitUntil(
        () => transcript(delta, threadId).length >= expected.length,
        "backfilled and live messages in Delta",
      );
      expect(transcript(delta, threadId)).toEqual(expected);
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
      await pi.client.prompt("/delta-share");
      await pi.waitForStatus("Delta: org");
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;

      await pi.client.prompt("/delta-pause");
      await pi.waitForStatus("Delta: paused");
      await pi.client.promptAndWait("while paused");
      expect(transcript(delta, threadId)).toEqual([]);

      await pi.client.prompt("/delta-resume");
      await pi.waitForStatus("Delta: org");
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

      await pi.client.prompt("/delta-share");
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
      await pi.waitForStatus("Delta: org");

      expect(delta.listThreads().filter((thread) => thread.external_id === sessionId)).toHaveLength(1);
    } finally {
      await pi.stop();
    }
  });

  it("restores shared and paused state across Pi restarts", async () => {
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
      await first.client.prompt("/delta-share");
      await first.waitForStatus("Delta: org");
    } finally {
      await first.stop();
    }

    const second = await startPi({ dir, env: delta.env, sessionFile });
    try {
      expect((await second.client.getState()).sessionId).toBe(sessionId);
      await second.waitForStatus("Delta: org");

      expect(delta.listThreads().filter((thread) => thread.external_id === sessionId)).toHaveLength(1);

      await second.client.prompt("/delta-pause");
      await second.waitForStatus("Delta: paused");
    } finally {
      await second.stop();
    }

    const third = await startPi({ dir, env: delta.env, sessionFile });
    try {
      expect((await third.client.getState()).sessionId).toBe(sessionId);
      await third.waitForStatus("Delta: paused");

      await third.client.prompt("/delta-resume");
      await third.waitForStatus("Delta: org");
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
      await first.client.prompt("/delta-share");
      await first.waitForStatus("Delta: connecting...");
      await waitUntil(() => existsSync(pidFile), "stalled delta wrapper to start");
    } finally {
      await first.stop();
    }

    const second = await startPi({ dir, env: delta.env, sessionFile });
    try {
      expect((await second.client.getState()).sessionId).toBe(sessionId);
      await second.waitForStatus("Delta: org");

      expect(delta.listThreads().filter((thread) => thread.external_id === sessionId)).toHaveLength(1);
    } finally {
      await second.stop();
    }
  });
});

function transcript(delta: DeltaHandle, threadId: string): string[] {
  const threads = delta.runJson(["thread", "show", "--format", "prose", threadId]) as { prose: { text: string }[] }[];
  return threads[0]!.prose.map(({ text }) => text);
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
