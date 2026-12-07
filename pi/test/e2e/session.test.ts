import { mkdtempSync, rmSync } from "node:fs";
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

  it("creates a real Delta thread on /delta-share and keeps Pi turns working", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);

    const pi = await startPi({ dir, env: delta.env });

    try {
      const { sessionId } = await pi.client.getState();
      expect(pi.status()).toBeUndefined();

      await pi.client.prompt("/delta-share");
      await pi.waitForStatus("Delta: org");

      const threads = delta.runJson(["thread", "list"]) as { id: string }[];
      expect(threads.length).toBeGreaterThanOrEqual(1);

      const created = delta.runJson(["thread", "create", "--source", "pi", "--external-id", sessionId]) as {
        thread_id: string;
        created: boolean;
      };
      expect(created.created).toBe(false);

      const status = delta.runJson([
        "thread",
        "status",
        created.thread_id,
        "--source",
        "pi",
        "--external-id",
        sessionId,
      ]) as {
        thread_id: string;
        producer: { source: string; external_id: string } | null;
      };

      expect(status.thread_id).toBe(created.thread_id);
      expect(status.producer?.source).toBe("pi");
      expect(status.producer?.external_id).toBe(sessionId);

      await pi.client.promptAndWait("hello");
      expect(await pi.client.getLastAssistantText()).toBe("Echo: hello");
    } finally {
      await pi.stop();
    }
  });
});
