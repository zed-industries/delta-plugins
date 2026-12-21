import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { producerId } from "../../../core/ids.ts";
import type { RecordingUpdate } from "../../../core/runtime/cli.ts";
import { parseSavedSessionState } from "../../../core/session.ts";
import { startCliStream } from "../../pi/cli-stream.ts";
import { startDelta } from "./delta.ts";
import type { DeltaHandle, DeltaOrganization } from "./delta.ts";
import { startPi } from "./pi.ts";
import type { PiHandle } from "./pi.ts";

const CONVERSATION_ONLY = "Syncing (conversation)";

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

  it("releases only the named lease and confirms local capture for the last owner", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "delta-checkout-release-")));
    tempDirs.push(dir);
    const repo = makeCheckout(dir);
    const { reference } = delta.runJson(["worktree", "create", repo, "--reuse-checkout"]) as { reference: string };
    const mount = () => {
      const controller = new AbortController();
      const stream = startCliStream(
        [delta.env.DELTA_CLI!, "--json", "worktree", "mount", reference, repo, "--existing-checkout"],
        { env: delta.env, signal: controller.signal },
      );
      return { ...stream, controller };
    };
    const first = mount();
    try {
      const a = JSON.parse(await first.firstLine) as { lease_id: string };
      const last = mount();
      try {
        const b = JSON.parse(await last.firstLine) as { lease_id: string };
        expect(a.lease_id).not.toBe(b.lease_id);
        expect(delta.runJson(["worktree", "release", a.lease_id])).toEqual({
          operation: "released",
          lease_id: a.lease_id,
          stopped: false,
        });
        expect(await first.exited).toMatchObject({ tag: "exited", exitCode: 0 });
        const stale = spawnSync(delta.env.DELTA_CLI!, ["--json", "worktree", "release", a.lease_id], {
          env: { ...process.env, ...delta.env },
        });
        expect(stale.status).not.toBe(0);
        writeFileSync(join(repo, "note.txt"), "final edit\n");
        expect(delta.runJson(["worktree", "release", b.lease_id])).toEqual({
          operation: "released",
          lease_id: b.lease_id,
          stopped: true,
        });
        expect(await last.exited).toMatchObject({ tag: "exited", exitCode: 0 });
      } finally {
        last.controller.abort();
      }
    } finally {
      first.controller.abort();
    }
  });

  it("keeps a shared checkout mounted until the background child exits", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "delta-child-lease-")));
    tempDirs.push(dir);
    const repo = makeCheckout(dir);
    writeFileSync(join(repo, "child.txt"), "hello");
    const calls = join(dir, "calls");
    const drop = join(dir, "drop-receipt");
    const mounts = join(dir, "mounts");
    const wrapper = join(dir, "delta-wrapper");
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$2:$3" = "worktree:mount" ]; then
  printf '%s\\n' "$4" >> ${shellQuote(mounts)}
fi
if [ "$2:$3" = "worktree:attach" ] && [ -f ${shellQuote(drop)} ]; then
  ${shellQuote(delta.env.DELTA_CLI!)} "$@" > /dev/null || exit 1
  mv ${shellQuote(drop)} ${shellQuote(`${drop}.done`)}
  exit 1
fi
if [ "$2:$3" = "thread:capture" ]; then
  printf '%s\\n' "$*" >> ${shellQuote(calls)}
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );
    const pi = await startPi({
      dir: repo,
      home: dir,
      profile: dir,
      subagents: true,
      env: { ...delta.env, DELTA_CLI: wrapper },
    });
    const mounted = () =>
      (
        delta.runJson(["worktree", "list"]) as { worktrees: { directories: { directory: string; state: string }[] }[] }
      ).worktrees
        .flatMap((t) => t.directories)
        .filter((d) => d.directory === repo && d.state === "mounted");
    let stopped = false;
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await pi.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
      const root = delta.listThreads().find((t) => t.external_id === sessionId)!.id;
      const parent = threadStatus(delta, root, sessionId).worktrees.items![0]!;
      writeFileSync(drop, "");
      await pi.client.promptAndWait("delegate background checkout");
      const result = (await pi.client.getMessages()).find((m) => m.role === "toolResult" && m.toolName === "subagent");
      if (result?.role !== "toolResult") throw new Error("Missing background launch");
      const { asyncDir } = result.details as { asyncDir: string };
      const status = () =>
        JSON.parse(readFileSync(join(asyncDir, "status.json"), "utf8")) as { steps: { sessionFile?: string }[] };
      await waitUntil(
        () => !!status().steps[0]?.sessionFile && threadChildren(delta, root).length === 1,
        "live background child",
      );
      const file = status().steps[0]!.sessionFile!;
      const { id } = JSON.parse(readFileSync(file, "utf8").split("\n")[0]!) as { id: string };
      const child = threadChildren(delta, root)[0]!.id;
      await waitUntil(
        () => existsSync(`${drop}.done`) && readFileSync(mounts, "utf8").trim().split("\n").length >= 3,
        "child remount after losing its attachment receipt",
      );
      expect(new Set(readFileSync(mounts, "utf8").trim().split("\n").slice(1))).toEqual(new Set([parent.reference]));
      await waitUntil(
        () => threadStatus(delta, child, id).worktrees.items?.[0]?.reference === parent.reference,
        "shared checkout",
      );
      expect(mounted()).toHaveLength(1);
      await pi.stop();
      stopped = true;
      expect(mounted()).toHaveLength(1);
      writeFileSync(join(repo, "release-child"), "");
      await waitUntil(() => mounted().length === 0, "last lease released");
      expect(transcript(delta, child).join("")).toContain("Child edited the checkout.");
      expect(readFileSync(join(repo, "note.txt"), "utf8")).toBe("child edit\n");
      const capture = readFileSync(calls, "utf8");
      for (const action of ["start", "stop"]) {
        expect(capture).toContain(`thread capture ${action} ${child} --source pi --external-id ${id} --tool-call-id`);
      }
    } finally {
      writeFileSync(join(repo, "release-child"), "");
      if (!stopped) {
        await pi.stop();
      }
    }
  });

  it.each(["Git failure", "missing path"])(
    "recovers checkout discovery after %s without another prompt",
    async (fault) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "delta-discovery-")));
      tempDirs.push(dir);
      const repo = makeCheckout(dir);
      writeFileSync(join(repo, "child.txt"), "hello");
      const failed = join(dir, "failed");
      const recover = join(dir, "recover");
      writeFileSync(
        join(dir, "git"),
        `#!/bin/sh
if [ "$1" = rev-parse ] && [ "$2" = --path-format=absolute ] && [ ! -e ${shellQuote(recover)} ]; then
  touch ${shellQuote(failed)}
  ${fault === "Git failure" ? "exit 128" : `printf '%s\\n' "$PWD" "$PWD/.git/temporarily-missing"; exit 0`}
fi
PATH=${shellQuote(process.env.PATH!)} exec git "$@"
`,
        { mode: 0o755 },
      );
      const pi = await startPi({
        dir: repo,
        home: dir,
        profile: dir,
        subagents: true,
        env: { ...delta.env, PATH: `${dir}:${process.env.PATH}` },
      });
      try {
        const { sessionId } = await pi.client.getState();
        await pi.client.prompt(share);
        await pi.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
        const root = delta.listThreads().find((t) => t.external_id === sessionId)!.id;
        const parent = threadStatus(delta, root, sessionId).worktrees.items![0]!;
        const run = pi.client.promptAndWait("delegate foreground");
        void run.catch(() => {});
        try {
          await waitUntil(() => existsSync(failed) && threadChildren(delta, root).length === 1, "failed discovery");
          const child = threadChildren(delta, root)[0]!.id;
          await waitUntil(
            () => transcript(delta, child).join("").includes("Child started."),
            "chat while Git is unavailable",
          );
          const items = () => threadStatus(delta, child, sessionId).worktrees.items;
          expect(items()).toEqual([]);
          writeFileSync(recover, "");
          await waitUntil(() => items()?.[0]?.reference === parent.reference, "automatic checkout recovery");
        } finally {
          writeFileSync(join(repo, "release-child"), "");
          await run;
        }
      } finally {
        await pi.stop();
      }
    },
  );

  it.each(["isolated", "shared"])(
    "does not attach or remount when shutdown interrupts the last %s policy check",
    async (mode) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "delta-release-race-")));
      tempDirs.push(dir);
      const repo = makeCheckout(dir);
      const calls = join(dir, "calls");
      const wrapper = join(dir, "delta-wrapper");
      writeFileSync(
        wrapper,
        `#!/bin/sh
if [ "$2" = worktree ]; then
  echo "$3" >> ${shellQuote(calls)}
  if [ "$3" = release ]; then
    touch ${shellQuote(join(dir, "release"))}
    sleep 0.4
  fi
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(dir, "git"),
        `#!/bin/sh
if [ "$2" = --path-format=absolute ] && grep -q '^mount$' ${shellQuote(calls)}; then
  touch ${shellQuote(join(dir, "waiting"))}
  while [ ! -f ${shellQuote(join(dir, "release"))} ]; do sleep 0.02; done
fi
PATH=${shellQuote(process.env.PATH!)} exec git "$@"
`,
        { mode: 0o755 },
      );
      const pi = await startPi({
        dir: repo,
        home: dir,
        profile: dir,
        subagents: true,
        env: { ...delta.env, PATH: `${dir}:${process.env.PATH}`, DELTA_CLI: wrapper },
      });
      try {
        await pi.client.prompt(share);
        await pi.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
        writeFileSync(calls, "");
        await pi.client.promptAndWait(`delegate ${mode} checkout`);
        expect(existsSync(join(dir, "waiting"))).toBe(true);
        expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(
          mode === "isolated" ? ["create", "mount", "release"] : ["mount"],
        );
        const { worktrees } = delta.runJson(["worktree", "list"]) as {
          worktrees: { directories: { directory: string; state: string }[] }[];
        };
        expect(worktrees.flatMap((t) => t.directories).some((d) => d.directory === repo && d.state === "mounted")).toBe(
          true,
        );
      } finally {
        writeFileSync(join(dir, "release"), "");
        await pi.stop();
      }
    },
  );

  it.each(["shared", "shared fork", "isolated", "isolated fork", "isolated denied"])(
    "syncs subagent edits in place: %s",
    async (mode) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "delta-child-checkout-")));
      tempDirs.push(dir);
      const repo = makeCheckout(dir);
      const denied = mode.includes("denied");
      if (denied) {
        mkdirSync(join(repo, ".delta"));
        writeFileSync(
          join(repo, ".delta", "settings.json"),
          JSON.stringify({ threads: { organization: "org_00000000000000000000000001" } }),
        );
        writeFileSync(join(repo, ".git", "info", "exclude"), "/.delta/settings.json\n");
      }
      const pi = await startPi({ dir: repo, home: dir, profile: dir, subagents: true, env: delta.env });
      try {
        const { sessionId } = await pi.client.getState();
        await pi.client.prompt(share);
        await pi.waitForWidget([
          withUploadProgress(`● Delta · Organization · ${denied ? "Files not syncing" : "Syncing"}`),
        ]);
        const root = delta.listThreads().find((t) => t.external_id === sessionId)!.id;
        const parent = threadStatus(delta, root, sessionId).worktrees.items!;
        await pi.client.promptAndWait(`delegate ${mode} checkout`);
        expect(await pi.client.getLastAssistantText()).toContain("Child edited the checkout.");
        await waitUntil(() => threadChildren(delta, root).length === 1, "recorded child");
        const child = threadChildren(delta, root)[0]!.id;
        await waitUntil(
          () => transcript(delta, child).join("").includes("Child edited the checkout."),
          "recorded child reply",
        );
        const result = (await pi.client.getMessages()).find(
          (m) => m.role === "toolResult" && m.toolName === "subagent",
        );
        if (result?.role !== "toolResult") throw new Error("Missing delegation result");
        const file = (result.details as { results: { sessionFile: string }[] }).results[0]!.sessionFile;
        const header = JSON.parse(readFileSync(file, "utf8").split("\n")[0]!) as { id: string; cwd: string };
        const items = () => threadStatus(delta, child, header.id).worktrees.items!;
        if (denied) {
          expect(items()).toEqual([]);
          return;
        }
        await waitUntil(() => items().length === 1, "child checkout");
        const reference = items()[0]!.reference;
        if (mode.startsWith("shared")) {
          expect(reference).toBe(parent[0]!.reference);
          expect(readFileSync(join(repo, "note.txt"), "utf8")).toBe("child edit\n");
        } else {
          expect(existsSync(header.cwd)).toBe(false);
          expect(pi.client.getStderr()).not.toContain("Couldn't confirm the final checkout sync");
          expect(reference).not.toBe(parent[0]!.reference);
          expect(readFileSync(join(repo, "note.txt"), "utf8")).toBe("initial content\n");
          const mirror = join(dir, "mirror");
          const reader = spawn(delta.env.DELTA_CLI!, ["--json", "worktree", "mount", reference, mirror], {
            env: { ...process.env, ...delta.env },
          });
          const closed = once(reader, "close");
          try {
            await waitUntil(
              () =>
                existsSync(join(mirror, "note.txt")) &&
                readFileSync(join(mirror, "note.txt"), "utf8") === "child edit\n",
              "isolated edits after cleanup",
            );
          } finally {
            reader.kill();
            await closed;
          }
        }
      } finally {
        await pi.stop();
      }
    },
  );

  it.each(["foreground", "background", "foreground fork", "background fork"])(
    "lets a %s child record itself while running",
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), "delta-child-live-"));
      tempDirs.push(dir);
      writeFileSync(join(dir, "child.txt"), "hello");
      const pi = await startPi({ dir, env: delta.env, subagents: true });
      try {
        const { sessionId } = await pi.client.getState();
        await pi.client.prompt(share);
        await waitUntil(() => delta.listThreads().some((thread) => thread.external_id === sessionId), "shared parent");
        const root = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
        await pi.client.promptAndWait("parent history");
        const run = pi.client.promptAndWait(`delegate ${mode}`);
        void run.catch(() => {});
        await waitUntil(() => threadChildren(delta, root).length === 1, "live child");
        const child = threadChildren(delta, root)[0]!.id;
        await waitUntil(() => transcript(delta, child).join("").includes("Child started."), "live child text");
        expect(transcript(delta, child).join("")).not.toContain("Child finished.");
        writeFileSync(join(dir, "release-child"), "");
        await run;
        await waitUntil(() => transcript(delta, child).join("").includes("Child finished."), "child finish");
        expect(fullThread(delta, child).name).toBe("worker · read the child fixture");
        const tree = delta.runJson(["thread", "tree", root]) as { threads: { agent_spawned: boolean }[] };
        expect(tree.threads[0]!.agent_spawned).toBe(true);
        expect(transcript(delta, child).filter((text) => text === "parent history")).toHaveLength(
          mode.includes("fork") ? 1 : 0,
        );
        if (mode.startsWith("foreground")) {
          const result = (await pi.client.getMessages()).find(
            (message) => message.role === "toolResult" && message.toolName === "subagent",
          );
          const details = (result?.role === "toolResult" ? result.details : undefined) as
            { runId?: string } | undefined;
          if (!details?.runId) throw new Error("expected the retained subagent run");
          appendFromCollaborator(delta, child, 1, { sessionUpdate: "state_update", state: "running" });
          appendFromCollaborator(delta, child, 2, {
            sessionUpdate: "user_message",
            messageId: "delta-child-question",
            content: [{ type: "text", text: "What is the next color?" }],
          });
          appendFromCollaborator(delta, child, 3, {
            sessionUpdate: "agent_message",
            messageId: "delta-child-answer",
            content: [{ type: "text", text: "The next color is ultramarine." }],
          });
          appendFromCollaborator(delta, child, 4, { sessionUpdate: "state_update", state: "idle" });
          await pi.client.promptAndWait(`resume child ${details.runId}`);
          expect(await pi.client.getLastAssistantText()).toContain("Revived run:");
          await waitUntil(
            () => transcript(delta, child).join("").includes("The child saw Delta's exchange."),
            "resumed child context",
          );
          expect(
            transcript(delta, child)
              .join("")
              .match(/The next color is ultramarine\./g),
          ).toHaveLength(1);
        }
        expect(
          transcript(delta, child)
            .join("")
            .match(/Child finished\./g),
        ).toHaveLength(1);
        expect(threadChildren(delta, root)).toEqual([{ id: child }]);
      } finally {
        writeFileSync(join(dir, "release-child"), "");
        await pi.stop();
      }
    },
  );

  it("backfills a background child without Delta only after the runner exits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-child-background-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "child.txt"), "hello");
    const pi = await startPi({ dir, env: delta.env, subagents: "parent-only" });
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await waitUntil(() => delta.listThreads().some((thread) => thread.external_id === sessionId), "shared parent");
      const root = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      await pi.client.promptAndWait("delegate background");
      const result = (await pi.client.getMessages()).find((m) => m.role === "toolResult" && m.toolName === "subagent");
      if (result?.role !== "toolResult") throw new Error("missing background launch");
      const { asyncDir } = result.details as { asyncDir: string };
      const status = () =>
        JSON.parse(readFileSync(join(asyncDir, "status.json"), "utf8")) as {
          steps: { sessionFile?: string }[];
          processTerminal?: { state: string };
        };
      await waitUntil(() => {
        const file = status().steps[0]?.sessionFile;
        return !!file && existsSync(file) && readFileSync(file, "utf8").includes("Child started.");
      }, "the background child to write its first message");
      const file = status().steps[0]!.sessionFile!;
      const { id } = JSON.parse(readFileSync(file, "utf8").split("\n")[0]!) as { id: string };
      const state = join(dir, "agent", "delta", "sessions", `${id}.json`);
      expect(existsSync(state)).toBe(false);
      expect(threadChildren(delta, root)).toEqual([]);
      writeFileSync(join(dir, "release-child"), "");
      await waitUntil(() => status().processTerminal?.state === "observed", "confirmed runner exit");
      await waitUntil(() => threadChildren(delta, root).length === 1, "background import");
      const child = threadChildren(delta, root)[0]!.id;
      await waitUntil(() => transcript(delta, child).join("").includes("Child finished."), "imported final reply");
      const text = transcript(delta, child).join("");
      expect(text.match(/Child started\./g)).toHaveLength(1);
      expect(text.match(/Child finished\./g)).toHaveLength(1);
      expect(readFileSync(file, "utf8")).not.toContain('"customType":"delta-turn"');
    } finally {
      writeFileSync(join(dir, "release-child"), "");
      await pi.stop();
    }
  });

  it.each(["active", "paused", "pause mid-run"])("records both sides of a delegation: %s", async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "delta-child-paused-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "child.txt"), "hello");
    const pi = await startPi({ dir, env: delta.env, subagents: true });
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await waitUntil(() => delta.listThreads().some((thread) => thread.external_id === sessionId), "shared parent");
      const root = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      const pending = () => pi.widget()?.[1]?.includes("offline-worker syncs on exit") === true;
      if (mode === "paused") {
        await livePrompt(pi, delta, dir, root, sessionId, "record a live turn");
        await pi.client.prompt("/delta-pause");
        writeFileSync(join(dir, "release-child"), "");
        await pi.client.promptAndWait("delegate offline");
        expect(threadChildren(delta, root)).toEqual([]);
        await pi.client.prompt("/delta-resume");
      } else {
        const run = pi.client.promptAndWait("delegate offline");
        await waitUntil(pending, "pending reminder while the child is running");
        expect(threadChildren(delta, root)).toEqual([]);
        if (mode === "pause mid-run") {
          await pi.client.prompt("/delta-pause");
          await pi.waitForWidget(["○ Delta · Organization · Paused"]);
        }
        writeFileSync(join(dir, "release-child"), "");
        await run;
        expect(pending()).toBe(false);
        if (mode === "pause mid-run") {
          const { entries } = await pi.client.getEntries();
          const reply = entries.findLastIndex(
            (entry) => entry.type === "message" && entry.message.role === "assistant",
          );
          const pause = entries.findIndex(
            (entry) => entry.type === "custom_message" && entry.customType === "delta-sync",
          );
          expect(pause).toBeGreaterThan(reply);
          await pi.client.prompt("/delta-resume");
        }
      }
      expect(await pi.client.getLastAssistantText()).toContain("Child finished.");
      await waitUntil(() => threadChildren(delta, root).length === 1, "recorded child");
      const child = threadChildren(delta, root)[0]!.id;
      await waitUntil(() => transcript(delta, child).join("").includes("Child finished."), "saved reply");
      await waitUntil(
        () => fullThread(delta, root).buffer.includes("Delegation: Run fan-out:"),
        "parent reply after delegation",
      );
      expect(fullThread(delta, root).buffer.match(/Child finished\./g)).toHaveLength(2);
      expect(pending()).toBe(false);
      expect(pi.notices().some((text) => text.includes("subagentOnlyExtensions"))).toBe(false);
      expect(
        transcript(delta, child)
          .join("")
          .match(/Child finished\./g),
      ).toHaveLength(1);
    } finally {
      writeFileSync(join(dir, "release-child"), "");
      await pi.stop();
    }
  });

  it("backfills a re-prompted child without Delta into its original thread", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-child-resume-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "child.txt"), "hello");
    writeFileSync(join(dir, "release-child"), "");
    const pi = await startPi({ dir, env: delta.env, subagents: "parent-only" });
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await waitUntil(() => delta.listThreads().some((t) => t.external_id === sessionId), "shared parent");
      const root = delta.listThreads().find((t) => t.external_id === sessionId)!.id;
      await pi.client.promptAndWait("delegate offline");
      const result = (await pi.client.getMessages()).find((m) => m.role === "toolResult" && m.toolName === "subagent");
      if (result?.role !== "toolResult") throw new Error("missing launch");
      await waitUntil(() => threadChildren(delta, root).length === 1, "child thread");
      const child = threadChildren(delta, root)[0]!.id;
      const text = () => transcript(delta, child).join("");
      await waitUntil(() => text().includes("Child finished."), "first import");
      await pi.client.promptAndWait(`resume child ${(result.details as { runId: string }).runId}`);
      await waitUntil(() => text().includes("The child did not see the exchange."), "resumed reply", 25_000);
      expect(fullThread(delta, child).name).toBe("offline-worker · read the child fixture");
      expect(threadChildren(delta, root)).toEqual([{ id: child }]);
      expect(text().match(/Child finished\./g)).toHaveLength(1);
      expect(text().match(/Read the Delta exchange\./g)).toHaveLength(1);
    } finally {
      await pi.stop();
    }
  });

  it("skips identical saves and does not reopen settled children or wake policy watchers on cursor saves", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "delta-child-io-")));
    tempDirs.push(dir);
    const log = join(dir, "io.log");
    writeFileSync(join(dir, "child.txt"), "hello");
    writeFileSync(join(dir, "release-child"), "");
    const pi = await startPi({ dir, env: { ...delta.env, PI_TEST_IO_LOG: log }, subagents: true });
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await waitUntil(() => delta.listThreads().some((t) => t.external_id === sessionId), "shared root");
      const root = delta.listThreads().find((t) => t.external_id === sessionId)!.id;
      await pi.client.promptAndWait("delegate offline");
      const result = (await pi.client.getMessages()).find((m) => m.role === "toolResult" && m.toolName === "subagent");
      if (result?.role !== "toolResult") throw new Error("missing launch");
      const file = (result.details as { results: { sessionFile: string }[] }).results[0]!.sessionFile;
      const id = (JSON.parse(readFileSync(file, "utf8").split("\n")[0]!) as { id: string }).id;
      const complete = () =>
        threadChildren(delta, root).filter((row) => transcript(delta, row.id).join("").includes("Child finished."))
          .length;
      await waitUntil(() => complete() === 1, "first import");
      const events = () => readFileSync(log, "utf8").split("\n");
      const mark = events().length - 1;
      await pi.client.promptAndWait("delegate offline");
      await waitUntil(() => complete() === 2, "second import");
      const later = events().slice(mark);
      expect(later).not.toContain(`readFile ${file}`);
      expect(later.some((line) => line.endsWith(`/${id}.lock`))).toBe(false);
      expect(later.some((line) => line.endsWith(`/${sessionId}.sync`))).toBe(false);
      expect(later.some((line) => line.endsWith(`/${sessionId}.json`))).toBe(true);
      expect(events()).toContain(`readFile ${file}`);
      expect(events().some((line) => line.endsWith(`/${id}.lock`))).toBe(true);
      await pi.client.prompt("/delta-pause");
      await waitUntil(
        () =>
          events()
            .slice(mark)
            .some((line) => line.endsWith(`/${sessionId}.sync`)),
        "pause notification",
      );
      expect(events()).not.toContain(`duplicate ${join(dir, "agent", "delta", "sessions", `${sessionId}.json`)}`);
    } finally {
      await pi.stop();
    }
  });

  it("records both same-agent workflow children before the workflow returns", async () => {
    const profile = realpathSync(mkdtempSync(join(tmpdir(), "delta-live-workflow-")));
    tempDirs.push(profile);
    const dir = makeCheckout(profile);
    writeFileSync(join(dir, "child.txt"), "hello");
    writeFileSync(
      join(dir, "workers.js"),
      `return await runs.all([
      { key: "left", agent: "leaf", task: "read the child fixture then change the checkout", async: false },
      { key: "right", agent: "leaf", task: "read the child fixture then change the checkout", async: false }
    ]);`,
    );
    const pi = await startPi({ dir, home: profile, profile, env: delta.env, subagents: true });
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await pi.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
      const root = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      const run = pi.client.promptAndWait("parallel workflow");
      void run.catch(() => {});
      try {
        await waitUntil(
          () =>
            threadChildren(delta, root).filter(({ id }) => transcript(delta, id).join("").includes("Child started."))
              .length === 2,
          "both running children",
        );
        const reference = threadStatus(delta, root, sessionId).worktrees.items![0]!.reference;
        const children = threadChildren(delta, root);
        await waitUntil(
          () =>
            children.every(
              ({ id }) => threadStatus(delta, id, sessionId).worktrees.items?.[0]?.reference === reference,
            ),
          "both children sharing the same checkout",
        );
      } finally {
        writeFileSync(join(dir, "release-child"), "");
        await run;
      }
      await waitUntil(
        () =>
          threadChildren(delta, root).filter(({ id }) =>
            transcript(delta, id).join("").includes("Child edited the checkout."),
          ).length === 2,
        "both completed children",
      );
      expect(readFileSync(join(dir, "note.txt"), "utf8")).toBe("child edit\n");
    } finally {
      await pi.stop();
    }
  });

  it("backfills a mixed workflow without replaying the inherited conversation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-child-parallel-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, "workers.js"),
      `return await runs.all([
      { key: "fork", agent: "leaf", task: "inherited task", context: "fork" },
      { key: "left", agent: "leaf", task: "left task" },
      { key: "right", agent: "leaf", task: "right task" }
    ]);`,
    );
    const pi = await startPi({ dir, env: delta.env, subagents: true });
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.promptAndWait("parent history");
      await pi.client.promptAndWait("parallel workflow");
      expect(await pi.client.getLastAssistantText()).toContain("Workflow completed");
      await pi.client.prompt(share);
      await waitUntil(() => delta.listThreads().some((thread) => thread.external_id === sessionId), "shared parent");
      const root = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      await pi.client.promptAndWait("later parent turn");
      const replies = () =>
        threadChildren(delta, root)
          .map(({ id }) => transcript(delta, id).at(-1))
          .sort();
      await waitUntil(() => {
        const current = replies();
        return ["left task", "right task", "inherited task"].every((task) =>
          current.some((reply) => reply?.includes(task)),
        );
      }, "all three workflow children");
      const tree = delta.runJson(["thread", "tree", root]) as { threads: { id: string; agent_spawned: boolean }[] };
      expect(tree.threads).toHaveLength(3);
      for (const child of tree.threads) {
        expect(child.agent_spawned).toBe(true);
        const messages = transcript(delta, child.id);
        expect(messages.filter((text) => text === "parent history")).toHaveLength(
          messages.at(-1)?.includes("inherited task") ? 1 : 0,
        );
        expect(messages).not.toContain("later parent turn");
      }
    } finally {
      await pi.stop();
    }
  });

  it("backfills a reopened session and replays a lost receipt live without duplicating turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-child-replay-"));
    tempDirs.push(dir);
    const storage = join(dir, "sessions");
    const parent = SessionManager.create(dir, storage);
    const source = SessionManager.create(dir, storage, { parentSession: parent.getSessionFile()! });
    const tool = fauxToolCall("subagent", { agent: "scout" });
    parent.appendMessage(fauxAssistantMessage([tool]));
    source.appendCustomEntry("delta-turn", { tag: "start", id: "original" });
    source.appendMessage({ role: "user", content: "original prompt", timestamp: 1 });
    source.appendMessage(fauxAssistantMessage("original reply"));
    source.appendCustomEntry("delta-turn", { tag: "finish", id: "original", stopReason: "end_turn" });
    parent.appendMessage({
      role: "toolResult",
      toolName: tool.name,
      toolCallId: tool.id,
      content: [],
      isError: false,
      timestamp: 1,
      details: {
        runId: "original",
        results: [{ agent: "scout", sessionFile: source.getSessionFile()!, context: "fresh" }],
      },
    });
    const marker = join(dir, "committed");
    const wrapper = join(dir, "drop-receipt");
    writeFileSync(
      wrapper,
      `#!/bin/sh
case "$2:$3:$*" in
  thread:append:*${source.getSessionId()}*)
    ${shellQuote(delta.env.DELTA_CLI!)} "$@" >/dev/null || exit 1
    : > ${shellQuote(marker)}
    exec sleep 30 ;;
esac
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );
    const reopened = await startPi({ dir, sessionFile: source.getSessionFile(), withoutDelta: true, env: delta.env });
    const pi = await startPi({ dir, sessionFile: parent.getSessionFile(), env: { ...delta.env, DELTA_CLI: wrapper } });
    let id: string;
    try {
      await reopened.client.promptAndWait("new writer");
      await pi.client.prompt(share);
      await waitUntil(() => existsSync(marker), "append accepted without receipt");
      const root = delta.listThreads().find((thread) => thread.external_id === parent.getSessionId())!.id;
      id = threadChildren(delta, root)[0]!.id;
      expect(transcript(delta, id)).toEqual(["original prompt", "original reply", "new writer", "Echo: new writer"]);
    } finally {
      await pi.stop();
      await reopened.stop();
    }
    const live = await startPi({ dir, sessionFile: source.getSessionFile(), env: delta.env });
    try {
      await live.client.promptAndWait("next prompt");
      await waitUntil(() => transcript(delta, id).includes("Echo: next prompt"), "live recording after replay");
      expect(transcript(delta, id)).toEqual([
        "original prompt",
        "original reply",
        "new writer",
        "Echo: new writer",
        "next prompt",
        "Echo: next prompt",
      ]);
    } finally {
      await live.stop();
    }
  });

  it("imports linked children in custom directories and rejects unrelated sessions in either directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-child-path-"));
    tempDirs.push(dir);
    const storage = join(dir, "sessions");
    const parent = SessionManager.create(dir, storage);
    const sessionFile = parent.getSessionFile()!;
    const child = (directory: string, parentSession: string, text: string) => {
      const source = SessionManager.create(dir, directory, { parentSession });
      source.appendMessage(fauxAssistantMessage(text));
      return { agent: "scout", sessionFile: source.getSessionFile()!, context: "fresh" };
    };
    const custom = join(dir, "custom");
    const outside = child(custom, sessionFile, "custom child");
    const results = [
      outside,
      child(storage, outside.sessionFile, "wrong parent"),
      child(custom, outside.sessionFile, "wrong parent outside"),
      child(join(storage, "forks"), sessionFile, "linked child"),
    ];
    const tool = fauxToolCall("subagent", { agent: "scout" });
    parent.appendMessage(fauxAssistantMessage([tool]));
    parent.appendMessage({
      role: "toolResult",
      toolName: tool.name,
      toolCallId: tool.id,
      content: [],
      isError: false,
      timestamp: 1,
      details: { runId: "scouts", results },
    });
    const pi = await startPi({ dir, env: delta.env, sessionFile });
    try {
      await pi.client.prompt(share);
      const root = () => delta.listThreads().find((thread) => thread.external_id === parent.getSessionId());
      await waitUntil(() => !!root(), "shared parent");
      const id = root()!.id;
      await waitUntil(
        () => threadChildren(delta, id).some((row) => transcript(delta, row.id).includes("linked child")),
        "verified child",
      );
      expect(
        threadChildren(delta, id)
          .flatMap((row) => transcript(delta, row.id))
          .sort(),
      ).toEqual(["custom child", "linked child"]);
    } finally {
      await pi.stop();
    }
  });

  it("imports branches inside a completed child, including nested launches, and continues the leaf live", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-child-branches-"));
    tempDirs.push(dir);
    const storage = join(dir, "sessions");
    const parent = SessionManager.create(dir, storage);
    const child = SessionManager.create(dir, storage, { parentSession: parent.getSessionFile()! });
    const nested = SessionManager.create(dir, storage, { parentSession: child.getSessionFile()! });
    const delegate = (from: SessionManager, to: SessionManager) => {
      const tool = fauxToolCall("subagent", { agent: "scout" });
      from.appendMessage(fauxAssistantMessage([tool]));
      from.appendMessage({
        role: "toolResult",
        toolName: tool.name,
        toolCallId: tool.id,
        content: [],
        isError: false,
        timestamp: 1,
        details: { results: [{ agent: "scout", sessionFile: to.getSessionFile()!, context: "fresh" }] },
      });
    };
    const prompt = (content: string) => child.appendMessage({ role: "user", content, timestamp: Date.now() });
    const base = prompt("common");
    child.appendMessage(fauxAssistantMessage("main only"));
    child.branch(base);
    const split = child.appendMessage(fauxAssistantMessage("alternative"));
    nested.appendMessage(fauxAssistantMessage("nested answer"));
    delegate(child, nested);
    child.branch(split);
    prompt("leaf");
    delegate(parent, child);

    const pi = await startPi({ dir, env: delta.env, sessionFile: parent.getSessionFile() });
    let leaf: string;
    try {
      await pi.client.prompt(share);
      const root = () => delta.listThreads().find((t) => t.external_id === parent.getSessionId());
      await waitUntil(() => !!root(), "shared parent");
      const id = root()!.id;
      await waitUntil(() => threadChildren(delta, id).length === 4, "child, two forks and nested agent");
      const { threads } = delta.runJson(["thread", "tree", id]) as {
        threads: { id: string; parent_id: string; agent_spawned: boolean }[];
      };
      const scout = threads.find((t) => t.parent_id === id && t.agent_spawned)!;
      const fork = threads.find((t) => t.parent_id === scout.id && !t.agent_spawned)!;
      leaf = threads.find((t) => t.parent_id === fork.id && !t.agent_spawned)!.id;
      const worker = threads.find((t) => t.parent_id === fork.id && t.agent_spawned)!;
      await waitUntil(() => transcript(delta, worker.id).includes("nested answer"), "nested recording");
      expect(transcript(delta, scout.id)).toEqual(["common", "main only"]);
      expect(transcript(delta, leaf)).toEqual(["common", "alternative", "leaf"]);
      await pi.client.prompt("/delta-pause");
      await pi.waitForWidget(["○ Delta · Organization · Paused"]);
      child.appendMessage(fauxAssistantMessage("while paused"));
      await pi.client.prompt("/delta-resume");
      await waitUntil(() => transcript(delta, leaf).includes("while paused"), "catch up without another launch");
    } finally {
      await pi.stop();
    }
    const live = await startPi({ dir, env: delta.env, sessionFile: child.getSessionFile() });
    try {
      await live.client.promptAndWait("continue");
      await waitUntil(() => transcript(delta, leaf).includes("Echo: continue"), "reopened branch");
      expect(transcript(delta, leaf)).toEqual([
        "common",
        "alternative",
        "leaf",
        "while paused",
        "continue",
        "Echo: continue",
      ]);
    } finally {
      await live.stop();
    }
  });

  it("finds children of an unshared branch and nested launches after restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-child-history-"));
    tempDirs.push(dir);
    const options = { dir, env: delta.env, subagents: true, treeNavigation: true };
    const first = await startPi({ ...options, withoutDelta: true });
    const { sessionId, sessionFile } = await first.client.getState();
    if (!sessionFile) throw new Error("expected saved Pi history");
    try {
      await first.client.promptAndWait("common");
      const split = (await first.client.getEntries()).leafId!;
      await first.client.promptAndWait("original");
      const original = (await first.client.getEntries()).leafId!;
      await first.client.prompt(`/test-tree ${split}`);
      await first.client.promptAndWait("delegate nested");
      expect(await first.client.getLastAssistantText()).toContain("nested response");
      await first.client.prompt(`/test-tree ${original}`);
    } finally {
      await first.stop();
    }
    const pi = await startPi({ ...options, sessionFile });
    try {
      await pi.promptWithSelections(share, ["Share entire session"]);
      await waitUntil(() => delta.listThreads().some((thread) => thread.external_id === sessionId), "shared parent");
      const root = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      await waitUntil(() => threadChildren(delta, root).length === 3, "the fork, child and grandchild");
      const tree = delta.runJson(["thread", "tree", root]) as {
        threads: { id: string; parent_id: string; agent_spawned: boolean }[];
      };
      const fork = tree.threads.find((row) => row.parent_id === root && !row.agent_spawned)!;
      const child = tree.threads.find((row) => row.parent_id === fork.id && row.agent_spawned)!;
      const grandchild = tree.threads.find((row) => row.parent_id === child.id && row.agent_spawned)!;
      await waitUntil(() => transcript(delta, grandchild.id).join("").includes("nested response"), "nested child text");
    } finally {
      await pi.stop();
    }
  });

  it("backfills Pi history on share and records new turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);

    // A Pi launched by another agent's bash inherits its environment, not its identity.
    const pi = await startPi({
      dir,
      env: { ...delta.env, PI_SUBAGENT_CHILD: "1", PI_SUBAGENT_RUNNER_PID: String(process.pid) },
    });

    try {
      const { sessionId } = await pi.client.getState();
      expect(pi.widget()).toBeUndefined();

      await pi.client.promptAndWait("before sharing");
      await pi.promptWithSelections("/delta-share", [`Use ${organization.name}`, "Cancel"]);
      await pi.waitForWidget(undefined);
      expect(delta.listThreads().some((thread) => thread.external_id === sessionId)).toBe(false);

      await pi.promptWithSelections("/delta-share", [`Use ${organization.name}`, `Members of ${organization.name}`]);
      const syncing = `● Delta · ${organization.name} · ${CONVERSATION_ONLY}`;
      await pi.waitForWidget([
        process.env.DELTA_REMOTE_URL === undefined
          ? `● Delta · ${organization.name} · Uploading (conversation)`
          : withUploadProgress(syncing),
      ]);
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

  it.each(["clean exit", "crash"] as const)("keeps one Delta writer and recovers the lock after a %s", async (exit) => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-lock-"));
    tempDirs.push(dir);
    const calls = join(dir, "contender-calls");
    const wrapper = join(dir, "contender-delta.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh
printf '%s\\n' "$*" >> ${shellQuote(calls)}
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );

    const handles = new Set<PiHandle>();
    try {
      const owner = await startPi({ dir, env: delta.env });
      handles.add(owner);
      await owner.client.promptAndWait("before sharing");
      const { sessionFile, sessionId } = await owner.client.getState();
      await owner.client.prompt(share);
      const syncStatus = withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`);
      await owner.waitForWidget([syncStatus]);
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      const original = ["before sharing", "Echo: before sharing"];
      await waitUntil(() => transcript(delta, threadId).length === original.length, "the original transcript");

      if (exit === "clean exit") {
        await owner.client.prompt("/delta-pause");
        await owner.waitForWidget(["○ Delta · Organization · Paused"]);
      }

      const contender = await startPi({
        dir: exit === "clean exit" ? join(dir, "other-profile") : dir,
        home: dir,
        sessionFile,
        env: { ...delta.env, DELTA_CLI: wrapper },
      });
      handles.add(contender);
      const lockNotice = "Delta · This session is open in another Pi window. Use /clone to sync separately.";
      await waitUntil(() => contender.notices().includes(lockNotice), "the second process's lock notice");
      await contender.client.promptAndWait("saved locally");
      expect(await contender.client.getLastAssistantText()).toBe("Echo: saved locally");

      await owner.stop(exit === "crash" ? "SIGKILL" : undefined);
      handles.delete(owner);
      await contender.client.promptAndWait("still local after the owner exits");
      expect(existsSync(calls)).toBe(false);
      expect(transcript(delta, threadId)).toEqual(original);
      await contender.stop();
      handles.delete(contender);

      const reopened = await startPi({ dir, sessionFile, env: delta.env });
      handles.add(reopened);
      if (exit === "clean exit") {
        await reopened.waitForWidget(["○ Delta · Organization · Paused"]);
        await reopened.client.prompt("/delta-resume");
      }
      const expected = [
        ...original,
        "saved locally",
        "Echo: saved locally",
        "still local after the owner exits",
        "Echo: still local after the owner exits",
      ];
      await waitUntil(() => transcript(delta, threadId).length >= expected.length, "the reopened recording");
      expect(transcript(delta, threadId)).toEqual(expected);
    } finally {
      await Promise.all([...handles].map((pi) => pi.stop()));
    }
  });

  it("watches tree forks on demand and catches up when returning to the original tip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-tree-"));
    tempDirs.push(dir);
    const watchLog = join(dir, "watches");
    const wrapper = join(dir, "delta-wrapper.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$2:$3" = "thread:watch" ]; then
  printf '%s %s\\n' "$4" "$$" >> ${shellQuote(watchLog)}
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );
    const watchPids = (thread: string): number[] =>
      existsSync(watchLog)
        ? readFileSync(watchLog, "utf8")
            .trim()
            .split("\n")
            .flatMap((line) => {
              const [id, pid] = line.split(" ");
              return id === thread ? [Number(pid)] : [];
            })
        : [];
    const options = { dir, env: { ...delta.env, DELTA_CLI: wrapper }, treeNavigation: true };
    let pi = await startPi(options);

    try {
      const { sessionId, sessionFile } = await pi.client.getState();
      await pi.client.prompt(share);
      await waitUntil(() => delta.listThreads().some((thread) => thread.external_id === sessionId), "the root thread");
      const root = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      await pi.client.promptAndWait("Common question");
      await pi.client.promptAndWait("Original direction");
      await waitUntil(() => transcript(delta, root).includes("Echo: Original direction"), "the root transcript");
      await waitUntil(() => watchPids(root).length === 1, "the initial root watch");
      const rootWatch = watchPids(root)[0]!;

      const { entries, leafId: rootTip } = await pi.client.getEntries();
      const common = entries.find(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "assistant" &&
          entry.message.content.some((part) => part.type === "text" && part.text === "Echo: Common question"),
      );
      if (!common || !rootTip) throw new Error("expected saved branch entries");

      const historyStatus = withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY} · Prompt here to fork`);
      await pi.client.prompt(`/test-tree ${common.id}`);
      expect((await pi.client.getEntries()).leafId).toBe(common.id);
      await pi.waitForWidget([historyStatus]);
      expect(threadChildren(delta, root)).toEqual([]);

      await pi.client.promptAndWait("Alternate direction");
      await waitUntil(() => threadChildren(delta, root).length === 1, "the submitted tree fork");
      const [child] = threadChildren(delta, root);
      if (!child) throw new Error("expected one fork");
      await waitUntil(() => transcript(delta, child.id).includes("Echo: Alternate direction"), "the child transcript");
      expect(transcript(delta, child.id)).toEqual([
        "Common question",
        "Echo: Common question",
        "Alternate direction",
        "Echo: Alternate direction",
      ]);
      expect(transcript(delta, root)).not.toContain("Alternate direction");
      await waitUntil(
        () => watchPids(child.id).some(isProcessAlive) && !isProcessAlive(rootWatch),
        "the child watch to replace the root watch",
      );

      const remotePrompt = "Remote prompt on the parent";
      const remoteReply = "Remote reply on the parent";
      appendFromCollaborator(delta, root, 1, { sessionUpdate: "state_update", state: "running" });
      appendFromCollaborator(delta, root, 2, {
        sessionUpdate: "user_message",
        messageId: "parent-prompt",
        content: [{ type: "text", text: remotePrompt }],
      });
      appendFromCollaborator(delta, root, 3, {
        sessionUpdate: "agent_message",
        messageId: "parent-reply",
        content: [{ type: "text", text: remoteReply }],
      });
      appendFromCollaborator(delta, root, 4, { sessionUpdate: "state_update", state: "idle" });
      const { entries: childEntries, leafId: childTip } = await pi.client.getEntries();
      expect(childEntries.filter((entry) => entry.type === "custom_message")).toEqual([]);

      await pi.client.prompt(`/test-tree ${rootTip}`);
      await pi.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
      await waitUntil(() => readFileSync(sessionFile!, "utf8").includes(remoteReply), "the queued parent messages");
      const { entries: caughtUp } = await pi.client.getEntries();
      const remote = caughtUp.filter((entry) => entry.type === "custom_message");
      expect(remote).toHaveLength(2);
      expect(remote[0]?.parentId).toBe(rootTip);
      expect(remote[0]?.content).toContain(remotePrompt);
      expect(remote[1]?.parentId).toBe(remote[0]?.id);
      expect(remote[1]?.content).toContain(remoteReply);
      expect(watchPids(root)).toHaveLength(2);

      await pi.client.promptAndWait("Back on original");
      await waitUntil(() => transcript(delta, root).includes("Echo: Back on original"), "the reused root");
      expect(threadChildren(delta, root)).toEqual([child]);
      expect(transcript(delta, child.id)).not.toContain("Back on original");

      await pi.stop();
      writeFileSync(watchLog, "");
      pi = await startPi({ ...options, sessionFile });
      await waitUntil(() => watchPids(root).length === 1, "the selected root watch after reopening");
      expect(watchPids(child.id)).toEqual([]);
      await pi.client.prompt(`/test-tree ${childTip}`);
      expect((await pi.client.getEntries()).leafId).toBe(childTip);
      await waitUntil(() => watchPids(child.id).length === 1, "the child watch to start on selection");
      await pi.client.promptAndWait("Back on the fork after restart");
      await waitUntil(
        () => transcript(delta, child.id).includes("Echo: Back on the fork after restart"),
        "the restored fork",
      );
      expect(threadChildren(delta, root)).toEqual([child]);
      expect(transcript(delta, root)).not.toContain("Back on the fork after restart");

      await pi.client.prompt("/test-tree-before-metadata");
      await pi.waitForWidget([historyStatus]);
      await pi.client.prompt("/delta-pause");
      await pi.waitForWidget(["○ Delta · Paused · Prompt here to fork"]);
    } finally {
      await pi.stop();
    }
  });

  it("resumes an explicit Pi fork after restart before its first new prompt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-fork-"));
    tempDirs.push(dir);
    const stalled = join(dir, "first-fork-create");
    const wrapper = join(dir, "delta-fork-wrapper.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$2:$3" = "thread:create" ]; then
  case " $* " in
    *" --parent "*) if [ ! -f ${shellQuote(stalled)} ]; then
      : > ${shellQuote(stalled)}
      exec sleep 30
    fi ;;
  esac
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );
    const options = { dir, env: { ...delta.env, DELTA_CLI: wrapper } };
    let pi = await startPi(options);

    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await waitUntil(() => delta.listThreads().some((thread) => thread.external_id === sessionId), "the root thread");
      const root = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      await pi.client.promptAndWait("Common question");
      await pi.client.promptAndWait("Replace this prompt");
      await waitUntil(() => transcript(delta, root).includes("Echo: Replace this prompt"), "the root transcript");

      const choice = (await pi.client.getForkMessages()).find(({ text }) => text === "Replace this prompt");
      if (!choice) throw new Error("expected a Pi fork target");
      expect((await pi.client.fork(choice.entryId)).cancelled).toBe(false);
      const { sessionId: forkId, sessionFile } = await pi.client.getState();
      expect(forkId).not.toBe(sessionId);
      if (!sessionFile) throw new Error("expected a saved fork");

      await waitUntil(() => existsSync(stalled), "the first Delta child create to start");
      expect(threadChildren(delta, root)).toEqual([]);
      await pi.stop();
      pi = await startPi({ ...options, sessionFile });

      await waitUntil(() => threadChildren(delta, root).length === 1, "the explicit fork before a new prompt");
      const [child] = threadChildren(delta, root);
      if (!child) throw new Error("expected one fork");
      expect(transcript(delta, child.id)).toEqual(["Common question", "Echo: Common question"]);
      await pi.client.promptAndWait("Explicit fork prompt");
      await waitUntil(
        () => transcript(delta, child.id).includes("Echo: Explicit fork prompt"),
        "the explicit fork reply",
      );
      expect(transcript(delta, root)).not.toContain("Explicit fork prompt");
      expect(threadChildren(delta, root)).toEqual([child]);
    } finally {
      await pi.stop();
    }
  });

  it.each(["root", "fork", "--yes", "-y"])("shares all branches: %s", async (from) => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-share-tree-"));
    tempDirs.push(dir);
    const { appending, release, wrapper } = writeAppendGate(dir, delta.env.DELTA_CLI!);
    const pi = await startPi({ dir, env: { ...delta.env, DELTA_CLI: wrapper }, treeNavigation: true });

    try {
      await pi.client.promptAndWait("Common question");
      await pi.client.promptAndWait("Original path");
      const { entries, leafId: originalTip } = await pi.client.getEntries();
      const split = entries.find(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "assistant" &&
          entry.message.content.some((part) => part.type === "text" && part.text === "Echo: Common question"),
      );
      if (!split || !originalTip) throw new Error("expected saved branch entries");

      for (const prompt of ["First fork", "Second fork"]) {
        await pi.client.prompt(`/test-tree ${split.id}`);
        await pi.client.promptAndWait(prompt);
      }

      const { sessionId, sessionFile } = await pi.client.getState();
      if (from === "root") {
        await pi.client.prompt(`/test-tree ${originalTip}`);
        await pi.client.prompt(share);
      } else if (from === "--yes" || from === "-y") {
        await pi.client.prompt(`${share} ${from}`);
      } else {
        await pi.promptWithSelections(share, ["Cancel"]);
        expect(delta.listThreads().some((thread) => thread.external_id === sessionId)).toBe(false);
        await pi.promptWithSelections(share, ["Share entire session"]);
      }

      await waitUntil(() => delta.listThreads().some((thread) => thread.external_id === sessionId), "the shared root");
      const root = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      await waitUntil(() => existsSync(appending), "the blocked parent append");
      expect(threadChildren(delta, root)).toEqual([]);
      writeFileSync(release, "");
      await waitUntil(() => {
        const children = threadChildren(delta, root);
        return children.length === 2 && children.every(({ id }) => transcript(delta, id).length === 4);
      }, "both pre-existing branches to sync");
      expect(transcript(delta, root)).toEqual([
        "Common question",
        "Echo: Common question",
        "Original path",
        "Echo: Original path",
      ]);
      expect(threadChildren(delta, root).map(({ id }) => transcript(delta, id))).toEqual(
        expect.arrayContaining([
          ["Common question", "Echo: Common question", "First fork", "Echo: First fork"],
          ["Common question", "Echo: Common question", "Second fork", "Echo: Second fork"],
        ]),
      );
      expect(readFileSync(sessionFile!, "utf8")).not.toContain('"customType":"delta-fork"');

      await pi.stop();
      const stateDir = join(dir, "agent", "delta", "sessions");
      expect(readdirSync(stateDir)).toEqual([`${sessionId}.json`]);
      const state = parseSavedSessionState(
        producerId(sessionId),
        JSON.parse(readFileSync(join(stateDir, `${sessionId}.json`), "utf8")) as unknown,
      );
      expect(Object.keys(state?.forks ?? {})).toHaveLength(2);
      expect(state?.root?.mode === "shared" ? state.root.binding.threadId : null).toBe(root);
      expect(
        Object.values(state?.forks ?? {}).map((thread) => (thread.mode === "shared" ? thread.binding.threadId : null)),
      ).toEqual(expect.arrayContaining(threadChildren(delta, root).map(({ id }) => id)));
    } finally {
      await pi.stop();
    }
  });

  it("picks up the parent acknowledgement for a fork opened in a second Pi process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-external-fork-"));
    tempDirs.push(dir);
    const { appending, release, wrapper } = writeAppendGate(dir, delta.env.DELTA_CLI!);
    const options = { dir, env: { ...delta.env, DELTA_CLI: wrapper } };
    const parent = await startPi(options);

    try {
      await parent.client.promptAndWait("Copied while waiting for Delta");
      const { sessionId, sessionFile } = await parent.client.getState();
      if (!sessionFile) throw new Error("expected a saved parent");

      await parent.client.prompt(share);
      await waitUntil(() => existsSync(appending), "the blocked parent append");
      const root = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      const child = await startPi({ ...options, forkFrom: sessionFile });
      try {
        expect((await child.client.getState()).sessionId).not.toBe(sessionId);
        expect(threadChildren(delta, root)).toEqual([]);
        writeFileSync(release, "");

        await waitUntil(() => threadChildren(delta, root).length === 1, "the fork without a child prompt");
        const [fork] = threadChildren(delta, root);
        if (!fork) throw new Error("expected one Delta fork");
        expect(transcript(delta, fork.id)).toEqual([
          "Copied while waiting for Delta",
          "Echo: Copied while waiting for Delta",
        ]);
      } finally {
        await child.stop();
      }
    } finally {
      await parent.stop();
    }
  });

  it("imports turns completed behind a blocked append without taking over a collaborator's turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-late-turn-"));
    tempDirs.push(dir);
    const blocked = join(dir, "appends-blocked");
    const appending = join(dir, "append-waiting");
    const wrapper = join(dir, "delta-blocking-wrapper.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$2:$3" = "thread:append" ] && [ -f ${shellQuote(blocked)} ]; then
  : > ${shellQuote(appending)}
  while [ -f ${shellQuote(blocked)} ]; do sleep 0.05; done
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );
    const pi = await startPi({ dir, env: { ...delta.env, DELTA_CLI: wrapper } });

    try {
      await pi.client.promptAndWait("first");
      const { sessionId } = await pi.client.getState();
      writeFileSync(blocked, "");
      await pi.client.prompt(share);
      await waitUntil(
        () => delta.listThreads().some((thread) => thread.external_id === sessionId),
        "the shared thread",
      );
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      await waitUntil(() => existsSync(appending), "the blocked append");
      await pi.client.promptAndWait("second");
      await pi.client.promptAndWait("hit the output token limit");
      await pi.client.promptAndWait("fourth");
      appendFromCollaborator(delta, threadId, 1, { sessionUpdate: "state_update", state: "running" });
      rmSync(blocked);

      const expected = [
        "first",
        "Echo: first",
        "second",
        "Echo: second",
        "hit the output token limit",
        "A partial reply.",
        "fourth",
        "Echo: fourth",
      ];
      await waitUntil(() => transcript(delta, threadId).includes("Echo: fourth"), "the late turns in Delta");
      expect(transcript(delta, threadId)).toEqual(expected);
      expect(fullThread(delta, threadId).buffer).toContain("stopped at its output token limit");
      expect(threadStatus(delta, threadId, sessionId).producer?.turn).toBeNull();
      expect(threadStatus(delta, threadId, "watch-e2e", "claude-code").producer?.turn?.status).toBe("running");
    } finally {
      await pi.stop();
    }
  });

  it("catches up a branch made while the Delta extension was inactive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-offline-branch-"));
    tempDirs.push(dir);
    const options = { dir, env: delta.env, treeNavigation: true };
    let pi = await startPi(options);

    try {
      await pi.client.promptAndWait("Common question");
      const { leafId: common } = await pi.client.getEntries();
      await pi.client.promptAndWait("Original path");
      const { sessionId, sessionFile } = await pi.client.getState();
      if (!common || !sessionFile) throw new Error("expected a saved Pi session");
      await pi.client.prompt(share);
      await waitUntil(() => delta.listThreads().some((thread) => thread.external_id === sessionId), "the shared root");
      const root = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      await waitUntil(() => transcript(delta, root).includes("Echo: Original path"), "the original path to sync");
      await pi.stop();

      pi = await startPi({ ...options, sessionFile, withoutDelta: true });
      await pi.client.prompt(`/test-tree ${common}`);
      await pi.client.promptAndWait("Made without Delta");
      expect(threadChildren(delta, root)).toEqual([]);
      await pi.stop();

      pi = await startPi({ ...options, sessionFile });
      await waitUntil(() => {
        const [child] = threadChildren(delta, root);
        return child !== undefined && transcript(delta, child.id).includes("Echo: Made without Delta");
      }, "the offline branch to sync on activation");
      expect(threadChildren(delta, root)).toHaveLength(1);
      expect(transcript(delta, root)).not.toContain("Made without Delta");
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
      await pi.waitForWidget([withUploadProgress(`● Delta · Private · ${CONVERSATION_ONLY}`)]);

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
      await pi.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;

      await livePrompt(pi, delta, dir, threadId, sessionId, "before pause");
      const live = ["before pause", "Echo: before pause"];
      await pi.client.prompt("/delta-pause");
      await pi.waitForWidget(["○ Delta · Organization · Paused"]);
      expect(pi.notices()).toContain("Delta · Syncing paused. Run /delta-resume when you want to continue.");
      await pi.client.prompt("/delta-pause");
      await pi.client.prompt("/delta-attach .");
      await waitUntil(
        () =>
          pi.notices().includes("Delta · Syncing is already paused. Run /delta-resume to continue.") &&
          pi.notices().includes("Delta · That path isn't in a Git repository."),
        "feedback for a repeated pause and an invalid checkout path",
      );
      await pi.client.promptAndWait("while paused");
      expect(transcript(delta, threadId)).toEqual(live);

      await pi.client.prompt("/delta-resume");
      await pi.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
      await pi.client.promptAndWait("after resume");
      await waitUntil(() => transcript(delta, threadId).includes("Echo: after resume"), "next live reply");
      expect(transcript(delta, threadId)).toEqual([
        ...live,
        "while paused",
        "Echo: while paused",
        "after resume",
        "Echo: after resume",
      ]);

      await pi.client.prompt("/delta-resume");
      await pi.client.prompt("/delta-pause");
      await pi.waitForWidget(["○ Delta · Organization · Paused"]);
      expect(
        pi.notices().filter((notice) => notice === "Delta · Resuming…" || notice.startsWith("Delta · Syncing paused.")),
      ).toEqual([
        "Delta · Syncing paused. Run /delta-resume when you want to continue.",
        "Delta · Resuming…",
        "Delta · Syncing paused. Run /delta-resume when you want to continue.",
      ]);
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
      await pi.waitForWidget(["◌ Delta · Organization · Starting sync"]);
      await waitUntil(() => existsSync(pidFile), "stalled delta wrapper to start");

      const stalledPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(isProcessAlive(stalledPid)).toBe(true);

      await pi.client.promptAndWait("while connecting");
      expect(await pi.client.getLastAssistantText()).toBe("Echo: while connecting");

      await pi.client.prompt("/delta-pause");
      await pi.waitForWidget(["○ Delta · Organization · Paused"]);
      await waitUntil(() => !isProcessAlive(stalledPid), "in-flight delta process to be aborted on pause");

      await pi.client.prompt("/delta-resume");
      await pi.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);

      expect(delta.listThreads().filter((thread) => thread.external_id === sessionId)).toHaveLength(1);
    } finally {
      await pi.stop();
    }
  });

  it("doesn't create a Delta thread until the session intent can be saved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-save-intent-"));
    tempDirs.push(dir);
    const pi = await startPi({ dir, env: delta.env });

    try {
      const { sessionId } = await pi.client.getState();
      const statePath = join(dir, "agent", "delta", "sessions", `${sessionId}.json`);
      mkdirSync(statePath, { recursive: true });
      await pi.client.prompt(share);
      await waitUntil(
        () => pi.notices().some((notice) => notice.includes("Couldn't save sync progress")),
        "save failure",
      );
      await pi.client.promptAndWait("Keep working while the disk write fails");
      expect(await pi.client.getLastAssistantText()).toBe("Echo: Keep working while the disk write fails");
      expect(delta.listThreads().some((thread) => thread.external_id === sessionId)).toBe(false);

      rmSync(statePath, { recursive: true });
      await waitUntil(() => delta.listThreads().some((thread) => thread.external_id === sessionId), "create to retry");
      const root = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      await waitUntil(() => transcript(delta, root).length === 2, "the prompt to backfill");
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
      await first.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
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
      await second.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);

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
      await third.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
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
      await first.waitForWidget(["◌ Delta · Organization · Starting sync"]);
      await waitUntil(() => existsSync(pidFile), "stalled delta wrapper to start");
    } finally {
      await first.stop();
    }

    const second = await startPi({ dir, env: delta.env, sessionFile });
    try {
      expect((await second.client.getState()).sessionId).toBe(sessionId);
      await second.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);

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
        await pi.waitForWidget([withUploadProgress(`● Delta · ${expectedAudience} · Syncing`)]);
        const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
        await waitUntil(
          () => threadStatus(delta, threadId, sessionId).worktrees.items?.length === 1,
          "automatic repository attachment",
        );
        const status = threadStatus(delta, threadId, sessionId);
        expect(status.upload?.organization_id).toBe(organization.id);

        await waitUntil(() => transcript(delta, threadId).length === 2, "automatic recording in Delta");
        await expectPublication(delta, threadId, sessionId, mode);
      } finally {
        await pi.stop();
      }
    },
  );

  it.each(["initial", "incremental", "fallback"] as const)(
    "preserves the model prefix when connecting: %s",
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
      tempDirs.push(dir);

      const publishedUrl = "https://delta.dev/join/thread_e2e_link#s=branch";
      const publish = join(dir, "publish");
      const statusCalled = join(dir, "status-called");
      const wrapper = join(dir, "delta-watch-publication");
      const published = shellQuote(JSON.stringify({ type: "url", url: publishedUrl }));
      writeFileSync(
        wrapper,
        `#!/bin/sh
case "$2:$3" in
  thread:status) touch ${shellQuote(statusCalled)}; exit 1 ;;
  thread:watch)
    printf '{"type":"ready","thread_id":"%s"}\\n' "$4"
    printf '%s\\n' '{"type":"live"}'
    if [ ! -f ${shellQuote(publish)} ]; then
      printf '%s\\n' '{"type":"url","url":null}' '{"type":"upload","upload":{"state":"queued","error":null}}'
      while [ ! -f ${shellQuote(publish)} ]; do sleep 0.05; done
    fi
    printf '%s\\n' ${published}
    exec sleep 60 ;;
esac
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
        { mode: 0o755 },
      );
      const env = { ...delta.env, DELTA_CLI: wrapper, PI_TEST_SYSTEM_UPDATES: mode === "incremental" ? "1" : "0" };

      const extraArgs = ["--skill", join(import.meta.dirname, "..", "..", "skills")];
      const first = await startPi({ dir, env, extraArgs });
      let sessionId: string;
      let sessionFile: string;
      const inspect = async (pi: PiHandle) => {
        await pi.client.promptAndWait("inspect Delta prompt");
        return JSON.parse((await pi.client.getLastAssistantText())!) as {
          sections: string[];
          skill: boolean;
          notices: string[];
        };
      };
      let sections: string[];
      let notices: string[];
      const connected = `[Delta] This Pi session is now connected to the Delta thread: ${publishedUrl}`;
      try {
        const state = await first.client.getState();
        sessionId = state.sessionId;
        sessionFile = state.sessionFile!;

        if (mode !== "initial") {
          expect(await inspect(first)).toEqual({ sections: [], skill: true, notices: [] });
        }
        await first.client.prompt("/delta-link");
        await waitUntil(
          () => first.notices().includes("Delta · This session isn't syncing to Delta yet. Run /delta-share to start."),
          "unbound /delta-link notice",
        );

        await first.client.prompt(share);
        await first.waitForWidget(["● Delta · Organization · Uploading (conversation)"]);
        const pending = await inspect(first);
        const description: unknown = expect.stringContaining("@zed-industries/delta-pi");
        expect(pending.sections).toEqual(mode === "fallback" ? [] : [description]);
        expect(pending.notices).toEqual(mode === "fallback" ? [description] : []);
        const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
        const count = mode === "initial" ? 2 : 4;
        await waitUntil(
          () => transcript(delta, threadId).length === count,
          "chat to record while publication is queued",
        );

        writeFileSync(publish, "");
        await first.waitForWidget([`● Delta · Organization · ${CONVERSATION_ONLY} · ${publishedUrl}`]);
        expect(first.notices().some((notice) => notice.includes(publishedUrl))).toBe(false);
        const published = await inspect(first);
        sections = published.sections;
        notices = published.notices;
        expect(sections).toEqual(
          mode === "incremental" ? [expect.stringContaining(`Thread: ${publishedUrl}`)] : pending.sections,
        );
        expect(notices).toEqual(mode === "incremental" ? [] : [...pending.notices, connected]);
        await waitUntil(() => transcript(delta, threadId).length === count + 2, "the next reply");
        expect(transcript(delta, threadId)).not.toContain(connected);
        const question = "/skill:delta-threads Why was this changed?";
        await first.client.promptAndWait(question);
        expect(await first.client.getLastAssistantText()).toBe("Loaded the Delta skill.");
        await waitUntil(() => transcript(delta, threadId).includes("Loaded the Delta skill."), "skill reply");
        expect(transcript(delta, threadId).slice(-2)).toEqual([question, "Loaded the Delta skill."]);

        await first.client.prompt("/delta-link");
        await waitUntil(
          () => first.notices().some((notice) => notice.includes(publishedUrl)),
          "/delta-link notice with URL",
        );
      } finally {
        await first.stop();
      }

      const second = await startPi({
        dir,
        env: { ...env, PI_TEST_SYSTEM_UPDATES: mode === "incremental" ? "0" : "1" },
        sessionFile,
        extraArgs,
      });
      try {
        expect((await second.client.getState()).sessionId).toBe(sessionId);
        await second.waitForWidget([`● Delta · Organization · ${CONVERSATION_ONLY} · ${publishedUrl}`]);
        expect(second.notices().some((notice) => notice.includes(publishedUrl))).toBe(false);
        expect(await inspect(second)).toEqual({ sections, skill: true, notices });
        await second.client.prompt("/delta-pause");
        const paused = "[Delta] The user paused synchronization with Delta.";
        expect(await inspect(second)).toEqual({ sections, skill: true, notices: [...notices, paused] });
        await second.client.prompt("/delta-resume");
        expect(await inspect(second)).toEqual({
          sections,
          skill: true,
          notices: [...notices, paused, "[Delta] The user resumed synchronization with Delta."],
        });
        expect(existsSync(statusCalled)).toBe(false);
      } finally {
        await second.stop();
      }

      SessionManager.open(sessionFile).appendCompaction("Earlier work", null, 2000);
      const compacted = await startPi({ dir, env, sessionFile, extraArgs });
      try {
        const promoted = await inspect(compacted);
        expect(promoted.sections).toEqual([expect.stringContaining(`Thread: ${publishedUrl}`)]);
        expect(promoted.notices).toEqual([]);
        expect(await inspect(compacted)).toEqual(promoted);
      } finally {
        await compacted.stop();
      }
      if (mode !== "initial") return;
      const custom = await startPi({
        dir,
        env,
        sessionFile,
        extraArgs: ["--no-skills", "--system-prompt", "Custom instructions"],
      });
      try {
        expect(await inspect(custom)).toMatchObject({ sections: [], skill: false });
      } finally {
        await custom.stop();
      }
    },
  );

  it("does not claim a collaborator's turn when paused before Delta receives the start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-unsent-start-"));
    tempDirs.push(dir);
    const blocked = join(dir, "blocked");
    const finished = join(dir, "finished");
    const wrapper = join(dir, "delta");
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$2:$3" = thread:append ]; then
  if [ ! -f ${shellQuote(blocked)} ]; then
    : > ${shellQuote(blocked)}
    exec sleep 30
  fi
  ${shellQuote(delta.env.DELTA_CLI!)} "$@"
  status=$?
  : > ${shellQuote(finished)}
  exit "$status"
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );
    const pi = await startPi({ dir, env: { ...delta.env, DELTA_CLI: wrapper } });
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await pi.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
      const thread = delta.listThreads().find((row) => row.external_id === sessionId)!.id;
      const run = pi.client.promptAndWait("wait for Delta to stop this turn", undefined, 20_000);
      try {
        await waitUntil(() => existsSync(blocked), "Pi to attempt its start");
        appendFromCollaborator(delta, thread, 1, { sessionUpdate: "state_update", state: "running" });
        await pi.client.prompt("/delta-pause");
        await pi.waitForWidget(["○ Delta · Organization · Paused"]);
        expect((await pi.client.getState()).isStreaming).toBe(true);
        // Delta waits up to 10s for an out-of-order start before reporting a gap.
        await waitUntil(() => existsSync(finished), "the pause flush to settle", 15_000);
        expect(threadStatus(delta, thread, "watch-e2e", "claude-code").producer?.turn?.status).toBe("running");
        expect(threadStatus(delta, thread, sessionId).producer?.turn).toBeNull();
        expect(pi.notices().some((notice) => notice.includes("may still show Pi running"))).toBe(false);
      } finally {
        await pi.client.abort();
        await run;
      }
    } finally {
      await pi.stop();
    }
  });

  it("takes over an active Delta turn, hides Pi's own activity, and stops when Delta stops the thread", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-live-turn-"));
    tempDirs.push(dir);
    const gate = join(dir, "allow-receipts");
    writeFileSync(gate, "");
    const wrapper = writePartialAppendWrapper(dir, gate, 1, delta.env.DELTA_CLI!);
    const pi = await startPi({ dir, env: { ...delta.env, DELTA_CLI: wrapper } });
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await pi.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;

      const prior = "other-producer";
      execFileSync(
        delta.env.DELTA_CLI!,
        ["--json", "thread", "append", threadId, "--source", "pi", "--external-id", prior, "--acknowledge", "local"],
        {
          env: { ...process.env, ...delta.env },
          input: `${JSON.stringify({
            schemaVersion: 1,
            sequence: 1,
            turnSequence: 1,
            update: { sessionUpdate: "state_update", state: "running" },
          })}\n`,
        },
      );
      expect(threadStatus(delta, threadId, prior).producer?.turn?.status).toBe("running");

      const pending = pi.client.promptAndWait("wait for Delta to stop this turn", undefined, 15_000);
      try {
        await waitUntil(
          () => threadStatus(delta, threadId, sessionId).producer?.turn?.status === "running",
          "Pi's turn to be running before any reply",
        );
        expect(threadStatus(delta, threadId, prior).producer?.turn?.status).toBe("superseded");
        await pi.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
        expect(delta.runJson(["thread", "stop", threadId])).toMatchObject({ stopped: true });
        await waitUntil(
          () => pi.notices().includes("Delta · Turn stopped from Delta."),
          "Pi to observe and act on the stop",
        );
        await pending;
      } finally {
        await pi.client.abort();
        await pending.catch(() => {});
      }

      expect(transcript(delta, threadId)).not.toContain("This reply should not be recorded.");
      await livePrompt(pi, delta, dir, threadId, sessionId, "next turn after stop");
      expect(transcript(delta, threadId)).toContain("Echo: next turn after stop");

      // Delta accepts the start, but Pi can't see its receipt before pause.
      rmSync(gate);
      const pausedRun = pi.client.promptAndWait("wait for Delta to stop this turn");
      try {
        await waitUntil(
          () => existsSync(gate) && threadStatus(delta, threadId, sessionId).producer?.turn?.status === "running",
          "the turn to be running before pause",
        );
        await pi.client.prompt("/delta-pause");
        await waitUntil(
          () => threadStatus(delta, threadId, sessionId).producer?.turn?.status === "finished",
          "pause to clear Pi's running indicator without stopping the local run",
        );
        expect((await pi.client.getState()).isStreaming).toBe(true);
      } finally {
        await pi.client.abort();
        await pausedRun;
      }
      const beforeResume = transcript(delta, threadId);
      await pi.client.promptAndWait("local while paused");
      expect(transcript(delta, threadId)).toEqual(beforeResume);
      await pi.client.prompt("/delta-resume");
      await waitUntil(() => transcript(delta, threadId).includes("Echo: local while paused"), "paused history");
      expect(transcript(delta, threadId)).toEqual([...beforeResume, "local while paused", "Echo: local while paused"]);
      expect(threadStatus(delta, threadId, sessionId).producer?.turn?.status).toBe("finished");
    } finally {
      await pi.stop();
    }
  });

  it("reconnects the watch and catches up on collaborator messages and tool results without echoing them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-watch-"));
    tempDirs.push(dir);
    const pidFile = join(dir, "watch.pid");
    const wrapper = join(dir, "delta-wrapper.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$2:$3" = "thread:watch" ]; then
  echo $$ > ${shellQuote(pidFile)}
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );

    const pi = await startPi({ dir, env: { ...delta.env, DELTA_CLI: wrapper } });
    const syncing = `● Delta · Organization · ${CONVERSATION_ONLY}`;
    const login = (delta.runJson(["auth", "status"]) as { account: { login: string } }).account.login;
    const unnamedTurn = [withUploadProgress(syncing, " · Turn running")];
    const namedTurn = [withUploadProgress(syncing, ` · ${login}'s turn running`)];
    try {
      const { sessionId, sessionFile } = await pi.client.getState();
      await pi.client.promptAndWait("Pi before sharing");
      await pi.client.prompt(share);
      await pi.waitForWidget([withUploadProgress(syncing)]);
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;

      let sequence = 1;
      const append = (update: RecordingUpdate | { sessionUpdate: "state_update"; state: "running" | "idle" }) =>
        appendFromCollaborator(delta, threadId, sequence++, update);

      append({ sessionUpdate: "state_update", state: "running" });
      await pi.waitForWidget(unnamedTurn);
      append({
        sessionUpdate: "user_message",
        messageId: "before-disconnect",
        content: [{ type: "text", text: "Before disconnect" }],
      });
      await pi.waitForWidget(namedTurn);
      await waitUntil(() => readFileSync(sessionFile!, "utf8").includes("Before disconnect"), "remote message in Pi");

      const remoteTool = {
        sessionUpdate: "tool_call_update",
        toolCallId: "read-note",
        title: "Read note.txt",
        kind: "read",
      } as const;
      append({ ...remoteTool, status: "in_progress" });
      append({
        ...remoteTool,
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Remote file contents" } }],
      });
      await waitUntil(
        () => readFileSync(sessionFile!, "utf8").includes("Remote file contents"),
        "completed remote tool result in Pi before reconnect",
      );

      const before = Number(readFileSync(pidFile, "utf8"));
      process.kill(before, "SIGTERM");
      await pi.waitForWidget([withUploadProgress(syncing, " · Activity retrying")]);
      append({
        sessionUpdate: "user_message",
        messageId: "during-disconnect",
        content: [{ type: "text", text: "During disconnect" }],
      });
      await pi.waitForWidget(namedTurn);
      const after = Number(readFileSync(pidFile, "utf8"));
      expect(after).not.toBe(before);

      append({
        sessionUpdate: "agent_message",
        messageId: "agent-reply",
        content: [{ type: "text", text: "Reply from the Delta agent" }],
      });
      append({ sessionUpdate: "state_update", state: "idle" });
      await pi.waitForWidget([withUploadProgress(syncing)]);
      await waitUntil(
        () => readFileSync(sessionFile!, "utf8").includes("Reply from the Delta agent"),
        "completed Delta agent reply in Pi",
      );

      expect(await pi.client.getLastAssistantText()).toBe("Echo: Pi before sharing");
      await pi.client.promptAndWait("read Delta context");
      const answer = (await pi.client.getLastAssistantText())!;
      expect(JSON.parse(answer)).toEqual([
        expect.stringMatching(/^\[Delta\] .+ wrote:\n\nBefore disconnect$/),
        expect.stringMatching(/^\[Delta\] Tool: Read note\.txt \(completed\)(?: \(.+\))?\n\nRemote file contents$/),
        expect.stringMatching(/^\[Delta\] .+ wrote:\n\nDuring disconnect$/),
        expect.stringMatching(/^\[Delta\] (?:Delta agent|.+ \(agent\)) wrote:\n\nReply from the Delta agent$/),
        expect.stringContaining("@zed-industries/delta-pi"),
      ]);
      await waitUntil(() => transcript(delta, threadId).includes(answer), "Pi's next reply in Delta");
      expect(
        transcript(delta, threadId).filter((text) => /(?:Before disconnect|Reply from the Delta agent)$/.test(text)),
      ).toEqual(["Before disconnect", "Reply from the Delta agent"]);

      await pi.client.prompt("/delta-pause");
      await pi.waitForWidget(["○ Delta · Organization · Paused"]);
      await waitUntil(() => !isProcessAlive(after), "the watch process to stop on pause");
    } finally {
      await pi.stop();
    }
  });

  it("delivers comments before the snapshot finishes and deduplicates them after restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-comment-"));
    tempDirs.push(dir);
    const wrapper = join(dir, "delta-wrapper.sh");
    const finishSnapshot = join(dir, "finish-snapshot");
    const frames = [
      {
        type: "comment",
        comment: {
          id: "comment-1",
          chain: "comment-1",
          agent: false,
          routed_to: null,
          author: { name: "Ada" },
          text: "Could this be simpler?",
          target: { kind: "file", path: "note.txt", regions: [{ first_line: 1, last_line: 1, text: "Before" }] },
        },
      },
      {
        type: "comment",
        comment: {
          id: "comment-reply-1",
          chain: "comment-1",
          after_id: "comment-1",
          agent: true,
          routed_to: null,
          author: { name: "Ada" },
          text: "I'll simplify it.",
          target: null,
        },
      },
      {
        type: "comment",
        comment: {
          id: "video-1",
          chain: "video-1",
          agent: false,
          author: { name: "Ada" },
          text: "The button jumps here.",
          target: {
            kind: "video",
            source: "inline video at 0:12.600",
            position_ms: 12600,
            rect_basis_points: { x: 0, y: 7500, width: 3300, height: 1250 },
          },
        },
      },
    ].map((frame) => shellQuote(JSON.stringify(frame)));
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$2:$3" = "thread:watch" ]; then
  printf '{"type":"ready","thread_id":"%s"}\\n' "$4"
  printf '%s\\n' ${frames.join(" ")}
  while [ ! -f ${shellQuote(finishSnapshot)} ]; do sleep 0.05; done
  printf '%s\\n' '{"type":"live"}' '{"type":"turn","state":"running","user":{"name":"Ada"}}'
  exec sleep 60
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );

    const env = { ...delta.env, DELTA_CLI: wrapper };
    const working = [`● Delta · Organization · ${CONVERSATION_ONLY} · Ada's turn running`];
    const first = await startPi({ dir, env });
    let sessionFile: string;
    try {
      await first.client.promptAndWait("Before sharing");
      sessionFile = (await first.client.getState()).sessionFile!;
      await first.client.prompt(share);
      await waitUntil(
        () => readFileSync(sessionFile, "utf8").includes("The button jumps here."),
        "comments before live",
      );
      writeFileSync(finishSnapshot, "");
      await first.waitForWidget(working);
      expect(await first.client.getLastAssistantText()).toBe("Echo: Before sharing");
      expect(readFileSync(sessionFile, "utf8")).toContain("Could this be simpler?");
      expect(readFileSync(sessionFile, "utf8")).toContain("I'll simplify it.");
    } finally {
      await first.stop();
    }

    const second = await startPi({ dir, env, sessionFile });
    try {
      await second.waitForWidget(working);
      await second.client.promptAndWait("read Delta context");
      expect(JSON.parse((await second.client.getLastAssistantText())!)).toEqual([
        "[Delta] Ada commented on note.txt:\n\n> Before\n\nCould this be simpler?",
        "[Delta] Ada (agent) replied to a comment:\n\nI'll simplify it.",
        "[Delta] Ada commented:\n\n> inline video at 0:12.600\n> Frame selection: left 0.00%, top 75.00%, width 33.00%, height 12.50%\n\nThe button jumps here.",
        expect.stringContaining("@zed-industries/delta-pi"),
      ]);
    } finally {
      await second.stop();
    }
  });

  it("shows a 2-line error widget on permanent share failure without blocking prompts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-"));
    tempDirs.push(dir);

    // Simulate a CLI disappearing between authentication and thread creation.
    const cli = join(dir, "delta");
    writeFileSync(
      cli,
      `#!/bin/sh
if [ "$2:$3" = thread:contract ]; then exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"; fi
test "$2:$3" = auth:status || exit 2
rm "$0"
echo '{"status":"signed_in"}'
`,
      { mode: 0o700 },
    );
    const pi = await startPi({ dir, env: { ...delta.env, DELTA_CLI: cli } });
    try {
      await pi.client.prompt(share);
      await pi.waitForWidget(["✕ Delta · Couldn't share", "Couldn't find Delta. Check the path in DELTA_CLI."]);
      expect(pi.notices()).toContain(
        "Delta · Couldn't share this session. Couldn't find Delta. Check the path in DELTA_CLI.",
      );

      await pi.client.promptAndWait("still works");
      expect(await pi.client.getLastAssistantText()).toBe("Echo: still works");
    } finally {
      await pi.stop();
    }
  });

  it("signs in on demand, then continues the original share", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-auth-"));
    tempDirs.push(dir);
    const cli = join(dir, "delta");
    const log = join(dir, "commands");
    writeFileSync(
      cli,
      `#!/bin/sh
if [ "$2" = auth ]; then echo "$2:$3:$4" >> ${shellQuote(log)}; fi
case "$2:$3" in
  auth:status) echo '{"status":"signed_out"}'; exit 1 ;;
  auth:login) test "$4" = --no-wait || exit 2
    echo '{"status":"pending","login_id":"attempt","url":"https://example.invalid/login","expires_at":"2030-01-01T00:00:00Z"}'; exit 0 ;;
  auth:wait) test "$4" = attempt || exit 2
    while [ ! -f "\${0%/*}/release" ]; do sleep 0.05; done
    echo '{"status":"signed_in"}'; exit 0 ;;
esac
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );
    const pi = await startPi({ dir, env: { ...delta.env, DELTA_CLI: cli } });
    try {
      expect(existsSync(log)).toBe(false);
      await pi.promptWithSelections(share, ["Not now"]);
      // The dialog helper writes the reply without waiting for Pi to process it.
      // Round-trip through Pi before starting another share.
      await pi.client.getState();
      expect(readFileSync(log, "utf8")).not.toContain("auth:login");
      await pi.promptWithSelections(share, ["Sign in"]);
      await waitUntil(
        () => pi.widget("delta-setup")?.includes("https://example.invalid/login") === true,
        "browser sign-in link",
      );
      expect(pi.widgetPlacement("delta-setup")).toBe("aboveEditor");
      expect(pi.widget("delta-setup")?.[0]).toBe("◌ Delta · Waiting for Delta sign-in…");
      expect(pi.widget("delta-setup")?.[1]).toContain("2030-01-01T00:00:00Z");
      await pi.client.prompt("/delta-pause");
      await waitUntil(() => pi.widget("delta-setup") === undefined, "dismissed sign-in");
      await pi.promptWithSelections(share, ["Sign in"]);
      writeFileSync(join(dir, "release"), "");
      await pi.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
      expect(pi.widget("delta-setup")).toBeUndefined();
      expect(readFileSync(log, "utf8")).toContain("auth:login:--no-wait\nauth:wait:attempt\n");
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
      await pi.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;

      await pi.client.promptAndWait("run tool workflow");
      expect(await pi.client.getLastAssistantText()).toBe("Workflow complete.");
      expect(readFileSync(join(dir, "note.txt"), "utf8")).toBe("after\n");
      await waitUntil(() => fullThread(delta, threadId).name === "run tool workflow", "title from the first prompt");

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

  it("captures editing tool boundaries on the mounted checkout without waiting for Delta", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-capture-"));
    tempDirs.push(dir);
    const repo = makeCheckout(dir);
    const calls = join(dir, "captures");
    const release = join(dir, "release-capture");
    const wrapper = join(dir, "delta-wrapper");
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$2:$3" = "thread:capture" ]; then
  printf '%s\\n' "$*" >> ${shellQuote(calls)}
  while [ ! -f ${shellQuote(release)} ]; do sleep 0.05; done
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );
    writeFileSync(join(repo, "pixel.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
    const pi = await startPi({ dir: repo, env: { ...delta.env, DELTA_CLI: wrapper } });
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await pi.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
      const thread = delta.listThreads().find((row) => row.external_id === sessionId)!.id;

      await pi.client.promptAndWait("run tool workflow");
      expect(await pi.client.getLastAssistantText()).toBe("Workflow complete.");
      expect(readFileSync(join(repo, "note.txt"), "utf8")).toBe("after\n");
      await waitUntil(
        () => existsSync(calls) && readFileSync(calls, "utf8").trim().split("\n").length >= 6,
        "the three editing tools' capture boundaries",
      );
      const toolIds = (await pi.client.getEntries()).entries.flatMap((entry) =>
        entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName !== "read"
          ? [entry.message.toolCallId]
          : [],
      );
      expect(toolIds).toHaveLength(3);
      const expected = toolIds.flatMap((id) =>
        (["start", "stop"] as const).map(
          (tag) =>
            `--json thread capture ${tag} ${thread} --source pi --external-id ${sessionId} --tool-call-id ${id} --${tag === "start" ? "started" : "ended"}-at`,
        ),
      );
      expect(
        readFileSync(calls, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.replace(/ \d+$/, ""))
          .sort(),
      ).toEqual(expected.sort());
    } finally {
      writeFileSync(release, "");
      await pi.stop();
    }
  });

  it("shows a notice in Delta when Pi hits its output token limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "delta-pi-stop-reason-"));
    tempDirs.push(dir);
    const pi = await startPi({ dir, env: delta.env });
    try {
      const { sessionId } = await pi.client.getState();
      await pi.client.prompt(share);
      await pi.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
      const thread = delta.listThreads().find((row) => row.external_id === sessionId)!.id;

      await livePrompt(pi, delta, dir, thread, sessionId, "hit the output token limit");
      await waitUntil(
        () => fullThread(delta, thread).buffer.includes("stopped at its output token limit"),
        "Delta's output token limit notice",
      );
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
      await second.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
      await waitUntil(
        () => threadStatus(delta, threadId, sessionId).producer?.next_sequence === 14,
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
    const inventoryCalled = join(dir, "inventory-called");
    const wrapper = join(dir, "delta-wrapper.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh
case "$2:$3" in
  thread:status|worktree:list) touch ${shellQuote(inventoryCalled)}; exit 1 ;;
esac
if [ "$2:$3" = "worktree:mount" ]; then
  printf '%s\\n' "$$" > ${shellQuote(dir)}/"$(basename "$5")".pid
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );

    const env = { ...delta.env, DELTA_CLI: wrapper };
    const pi = await startPi({ dir: repo, env });
    const syncing = [withUploadProgress("● Delta · Organization · Syncing")];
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
      await waitUntil(
        () => threadStatus(delta, threadId, sessionId).worktrees.items?.length === 1,
        "the current repository to attach automatically",
      );
      reference = threadStatus(delta, threadId, sessionId).worktrees.items![0]!.reference;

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
        () => pi.notices().some((notice) => notice.includes("This repository is already syncing")),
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
      await pi.client.prompt("/delta-attach .");
      await waitUntil(
        () => pi.notices().includes("Delta · Resume Delta syncing before attaching this repository."),
        "feedback for attaching a valid checkout while paused",
      );
      expect(readFileSync(join(repo, "note.txt"), "utf8")).toBe("a live uncommitted edit\n");
    } finally {
      await pi.stop();
    }

    rmSync(mountPid);
    rmSync(additionalPid);
    const resumed = await startPi({ dir: repo, env, sessionFile });
    try {
      await resumed.waitForWidget(["○ Delta · Organization · Paused"]);
      await resumed.client.prompt("/delta-resume");
      await waitUntil(() => existsSync(mountPid) && existsSync(additionalPid), "both repository mounts to restart");
      await resumed.waitForWidget(syncing);
      expect(threadStatus(delta, threadId, sessionId).worktrees.items?.map((item) => item.reference)).toEqual(
        references,
      );
      expect(existsSync(inventoryCalled)).toBe(false);

      const repoPid = Number(readFileSync(mountPid, "utf8"));
      const addedPid = Number(readFileSync(additionalPid, "utf8"));
      await resumed.client.prompt("/delta-detach additional repo");
      await waitUntil(
        () => threadStatus(delta, threadId, sessionId).worktrees.items?.length === 1,
        "the added checkout to detach by name",
      );
      await resumed.waitForWidget(syncing);
      await waitUntil(() => !isProcessAlive(addedPid), "only the added checkout mount to stop");
      expect(isProcessAlive(repoPid)).toBe(true);
      expect(threadStatus(delta, threadId, sessionId).worktrees.items).toMatchObject([{ reference }]);
    } finally {
      await resumed.stop();
    }
  });

  it("delivers a saved recovery from the Delta transcript once, without a status call", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "delta-pi-recovery-fork-")));
    tempDirs.push(dir);
    const repo = makeCheckout(dir);
    const watchPid = join(dir, "watch.pid");
    const wrapper = join(dir, "delta-wrapper.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh
case "$2:$3" in
  thread:status) exit 1 ;;
  thread:watch) echo $$ > ${shellQuote(watchPid)} ;;
esac
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );

    const env = { ...delta.env, DELTA_CLI: wrapper };
    const syncing = [withUploadProgress("● Delta · Organization · Syncing")];
    const recoveryEntries = (sessionFile: string) =>
      readFileSync(sessionFile, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; customType?: string; content?: string })
        .filter(
          (entry) => entry.customType === "delta-remote-message" && entry.content?.includes("<local-changes-forked "),
        );
    const checkout = () => {
      const { worktrees } = delta.runJson(["worktree", "list"]) as {
        worktrees: { reference: string; directories: { directory: string; state: string }[] }[];
      };
      return worktrees
        .flatMap(({ reference, directories }) => directories.map((directory) => ({ reference, ...directory })))
        .find(({ directory }) => directory === repo);
    };
    const withMount = async (reference: string, directory: string, check: (note: string) => void) => {
      const mount = spawn(delta.env.DELTA_CLI!, ["--json", "worktree", "mount", reference, directory], {
        env: { ...process.env, ...delta.env },
        stdio: ["ignore", "ignore", "inherit"],
      });
      const closed = once(mount, "close");
      try {
        const note = join(directory, "note.txt");
        await waitUntil(() => existsSync(note), `worktree ${reference} to materialize`);
        check(note);
      } finally {
        mount.kill();
        await closed;
      }
    };

    const pi = await startPi({ dir: repo, env });
    let sessionFile: string;
    let threadId: string;
    try {
      const state = await pi.client.getState();
      sessionFile = state.sessionFile!;
      await pi.client.promptAndWait("keep working in Pi");
      await pi.client.prompt(share);
      await pi.waitForWidget(syncing);

      threadId = delta.listThreads().find((thread) => thread.external_id === state.sessionId)!.id;
      const { reference } = checkout()!;
      await waitUntil(() => transcript(delta, threadId).length === 2, "the initial Pi turn to be recorded");

      await pi.client.prompt("/delta-pause");
      await waitUntil(() => checkout()?.state === "inactive", "Delta to finish releasing the original checkout");
      const localEdit = "saved from the paused checkout\n";
      const sharedEdit = "changed in the shared worktree\n";
      writeFileSync(join(repo, "note.txt"), localEdit);
      execFileSync(
        "git",
        ["-c", "user.name=Pi Test", "-c", "user.email=pi-test@example.invalid", "commit", "-qam", "Local edit"],
        {
          cwd: repo,
        },
      );

      await withMount(reference, join(dir, "mirror"), (note) => {
        writeFileSync(note, sharedEdit);
        delta.runJson(["add", note]);
      });
      await pi.client.prompt("/delta-resume");
      await pi.waitForWidget(syncing);
      expect(readFileSync(join(repo, "note.txt"), "utf8")).toBe(sharedEdit);
      await waitUntil(() => recoveryEntries(sessionFile).length > 0, "Pi to receive the recovery event");

      expect(fullThread(delta, threadId).buffer.match(/<local-changes-forked\b/g)).toHaveLength(1);
      const [entry] = recoveryEntries(sessionFile);
      const fork = entry?.content?.match(/<local-changes-forked[^>]*\bfork="([^"]+)"/)?.[1];
      expect(fork).toBeTruthy();
      await withMount(fork!, join(dir, "recovered"), (note) => {
        expect(readFileSync(note, "utf8")).toBe(localEdit);
      });

      process.kill(Number(readFileSync(watchPid, "utf8")), "SIGTERM");
      await pi.waitForWidget([withUploadProgress("● Delta · Organization · Syncing", " · Activity retrying")]);
      await pi.waitForWidget(syncing);
      expect(recoveryEntries(sessionFile)).toEqual([entry]);
    } finally {
      await pi.stop();
    }

    const reopened = await startPi({ dir: repo, env, sessionFile });
    try {
      await reopened.waitForWidget(syncing);
      await reopened.client.promptAndWait("keep working after reopening");
      await waitUntil(
        () => transcript(delta, threadId).includes("Echo: keep working after reopening"),
        "recording to continue after reopening",
      );
      expect(fullThread(delta, threadId).buffer.match(/<local-changes-forked\b/g)).toHaveLength(1);
      await reopened.client.promptAndWait("read Delta context");
      const context = JSON.parse((await reopened.client.getLastAssistantText())!) as string[];
      expect(context.filter((message) => message.includes("<local-changes-forked "))).toEqual([
        expect.stringMatching(/delta worktree diff .* --merge .* --version /),
      ]);
    } finally {
      await reopened.stop();
    }
  });

  it("retries detaching the starting checkout after restart without remounting it", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "delta-pi-checkout-detach-")));
    tempDirs.push(dir);
    const repo = makeCheckout(dir);
    const allowDetach = join(dir, "allow-detach");
    const mountLog = join(dir, "mounts");
    const wrapper = join(dir, "delta-wrapper.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh
case "$2:$3" in
  worktree:detach)
    if [ ! -f ${shellQuote(allowDetach)} ]; then
      printf '%s\\n' '{"error":{"code":"app_unavailable","message":"Delta stopped","retryable":true}}'
      exit 1
    fi ;;
  worktree:mount) echo mount >> ${shellQuote(mountLog)} ;;
esac
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );
    const env = { ...delta.env, DELTA_CLI: wrapper };
    const first = await startPi({ dir: repo, env });
    let sessionFile: string;
    let sessionId: string;
    let threadId: string;
    try {
      const state = await first.client.getState();
      sessionId = state.sessionId;
      sessionFile = state.sessionFile!;
      await first.client.prompt(share);
      await first.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
      threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      await first.client.prompt("/delta-detach");
      await waitUntil(
        () => first.notices().includes(`Delta · Checkouts:\n${repo}`),
        "the starting checkout to be listed",
      );

      await first.client.prompt("/delta-detach .");
      await first.waitForWidget([withUploadProgress(`● Delta · Organization · Retrying detach of ${basename(repo)}`)]);
      expect(threadStatus(delta, threadId, sessionId).worktrees.items).toHaveLength(1);
      await first.client.promptAndWait("chat while detach waits");
      await waitUntil(() => transcript(delta, threadId).length === 2, "chat to record while detach retries");
    } finally {
      await first.stop();
    }

    writeFileSync(allowDetach, "");
    const restored = await startPi({ dir: repo, env, sessionFile });
    try {
      expect((await restored.client.getState()).sessionId).toBe(sessionId);
      await restored.waitForWidget([withUploadProgress(`● Delta · Organization · ${CONVERSATION_ONLY}`)]);
      await waitUntil(
        () => threadStatus(delta, threadId, sessionId).worktrees.items?.length === 0,
        "the saved detach to remove the worktree from Delta",
      );
      expect(readFileSync(mountLog, "utf8")).toBe("mount\n");
      expect(readFileSync(join(repo, "note.txt"), "utf8")).toBe("initial content\n");
      await restored.client.promptAndWait("chat still syncs");
      await waitUntil(() => transcript(delta, threadId).length === 4, "conversation-only recording after detach");
    } finally {
      await restored.stop();
    }
  });

  it("reuses the same checkout worktree when sharing a second session", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "delta-pi-checkout-reuse-")));
    tempDirs.push(dir);
    const repo = makeCheckout(dir);
    const syncing = [withUploadProgress("● Delta · Organization · Syncing")];

    const first = await startPi({ dir: repo, env: delta.env });
    try {
      const { sessionId } = await first.client.getState();
      await first.client.prompt(share);
      await first.waitForWidget(syncing);
      const firstThread = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      const worktrees = threadStatus(delta, firstThread, sessionId).worktrees.items;
      expect(worktrees).toHaveLength(1);

      const second = await startPi({ dir: repo, env: delta.env });
      try {
        const { sessionId: secondSession } = await second.client.getState();
        await second.client.prompt(share);
        await second.waitForWidget(syncing);
        const secondThread = delta.listThreads().find((thread) => thread.external_id === secondSession)!.id;
        expect(secondThread).not.toBe(firstThread);
        expect(
          threadStatus(delta, secondThread, secondSession).worktrees.items?.map(({ reference }) => reference),
        ).toEqual(worktrees?.map(({ reference }) => reference));
      } finally {
        await second.stop();
      }
    } finally {
      await first.stop();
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
      await pi.waitForWidget([withUploadProgress("● Delta · Organization · Files not syncing")]);
      const threadId = delta.listThreads().find((thread) => thread.external_id === sessionId)!.id;
      await waitUntil(
        () => pi.notices().some((notice) => notice.includes("requires a different Delta organization")),
        "the separate checkout policy notice",
      );
      expect(threadStatus(delta, threadId, sessionId).worktrees.items).toEqual([]);

      await pi.client.promptAndWait("chat still syncs");
      await waitUntil(() => transcript(delta, threadId).length === 2, "chat recorded without attaching the checkout");
      expect(transcript(delta, threadId)).toEqual(["chat still syncs", "Echo: chat still syncs"]);
    } finally {
      await pi.stop();
    }
  });

  it("joins a shared thread into a mounted checkout, replays history, syncs edits, and recovers its mount", async () => {
    const dirA = realpathSync(mkdtempSync(join(tmpdir(), "delta-pi-join-a-")));
    const dirB = realpathSync(mkdtempSync(join(tmpdir(), "delta-pi-join-b-")));
    tempDirs.push(dirA, dirB);
    const repo = makeCheckout(dirA);
    const mountPidFile = join(dirB, "mount.pid");
    const snapshotStarted = join(dirB, "snapshot-started");
    const replayWaiting = join(dirB, "replay-waiting");
    const allowReplay = join(dirB, "allow-replay");
    const additional = makeCheckout(dirB, "api");
    const denied = join(dirB, "view-only");
    const wrapper = join(dirB, "delta-wrapper.sh");
    writeFileSync(
      wrapper,
      `#!/bin/sh
if [ "$2:$3" = "thread:mount" ] && [ "$7" != "--join" ]; then
  echo $$ > ${shellQuote(mountPidFile)}
fi
if [ "$2:$3" = "thread:watch" ]; then
  if [ -f ${shellQuote(snapshotStarted)} ]; then
    touch ${shellQuote(replayWaiting)}
    while [ ! -f ${shellQuote(allowReplay)} ]; do sleep 0.05; done
  fi
  touch ${shellQuote(snapshotStarted)}
fi
if [ -f ${shellQuote(denied)} ] && [ "$2" = "worktree" ] && { [ "$3" = "attach" ] || [ "$3" = "detach" ]; }; then
  echo '{"error":{"code":"view_only","message":"You only have view access.","retryable":false}}'
  exit 1
fi
exec ${shellQuote(delta.env.DELTA_CLI!)} "$@"
`,
      { mode: 0o755 },
    );

    const first = await startPi({ dir: repo, env: delta.env });
    const second = await startPi({ dir: dirB, env: { ...delta.env, DELTA_CLI: wrapper } });
    try {
      const { sessionId: firstSessionId } = await first.client.getState();
      await first.client.promptAndWait("Hello from session A");
      await first.client.prompt(share);
      await first.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
      const threadId = delta.listThreads().find((thread) => thread.external_id === firstSessionId)!.id;
      await waitUntil(() => transcript(delta, threadId).length === 2, "session A history recorded");

      await second.client.promptAndWait("stay in previous session");
      const beforeJoin = await second.client.getState();

      await second.client.prompt(`/delta-join ${threadId}`);
      await waitUntil(() => existsSync(replayWaiting), "joined session watch to start");

      const afterJoin = await second.client.getState();
      expect(afterJoin.sessionId).not.toBe(beforeJoin.sessionId);
      expect(afterJoin.sessionFile).toBeTruthy();

      const header = JSON.parse(readFileSync(afterJoin.sessionFile!, "utf8").split("\n", 1)[0]!) as { cwd: string };
      expect(realpathSync(header.cwd)).not.toBe(realpathSync(repo));
      expect(readFileSync(join(header.cwd, "note.txt"), "utf8")).toBe("initial content\n");

      const remote = () =>
        SessionManager.open(afterJoin.sessionFile!)
          .getBranch()
          .filter((entry) => entry.type === "custom_message");
      const seeded = remote();
      expect(seeded.map((entry) => entry.content)).toEqual([
        expect.stringContaining("Hello from session A"),
        expect.stringContaining("Echo: Hello from session A"),
      ]);
      await first.client.promptAndWait("during handoff");
      await waitUntil(() => transcript(delta, threadId).length === 4, "new messages before replay");
      writeFileSync(allowReplay, "");
      await second.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
      await waitUntil(() => remote().length >= 4, "joined session to catch up");
      const caughtUp = remote();
      expect(caughtUp.slice(0, seeded.length)).toEqual(seeded);
      expect(caughtUp.slice(seeded.length).map((entry) => entry.content)).toEqual([
        expect.stringContaining("during handoff"),
        expect.stringContaining("Echo: during handoff"),
      ]);

      writeFileSync(join(header.cwd, "note.txt"), "edited in joined session\n");
      await waitUntil(
        () => readFileSync(join(repo, "note.txt"), "utf8") === "edited in joined session\n",
        "joined checkout edit to sync back to session A",
      );

      await second.client.promptAndWait("Hello from joined session");
      await waitUntil(() => transcript(delta, threadId).length === 6, "joined turn recorded without echoing history");
      expect(transcript(delta, threadId)).toEqual([
        "Hello from session A",
        "Echo: Hello from session A",
        "during handoff",
        "Echo: during handoff",
        "Hello from joined session",
        "Echo: Hello from joined session",
      ]);

      await second.client.prompt("/delta-detach");
      await waitUntil(() => second.notices().some((notice) => notice.includes(header.cwd)), "joined checkout listed");
      await second.client.prompt(`/delta-detach ${header.cwd}`);
      await waitUntil(
        () => second.notices().some((notice) => notice.includes("Pi is running in this joined checkout")),
        "protect Pi's working directory",
      );

      const items = () => threadStatus(delta, threadId, firstSessionId).worktrees.items!;
      const settings = join(additional, ".delta", "settings.json");
      mkdirSync(join(additional, ".delta"));
      writeFileSync(settings, JSON.stringify({ threads: { organization: "other_org" } }));
      await second.client.prompt(`/delta-attach ${additional}`);
      await waitUntil(
        () => second.notices().some((notice) => notice.includes("requires a different Delta organization")),
        "repository policy refusal",
      );
      expect(items()).toHaveLength(1);

      writeFileSync(settings, JSON.stringify({ threads: { organization: organization.id } }));
      writeFileSync(denied, "");
      await second.client.prompt(`/delta-attach ${additional}`);
      await waitUntil(
        () => second.notices().some((notice) => notice.includes("only have view access")),
        "attach permission refusal",
      );
      expect(items()).toHaveLength(1);
      await second.client.promptAndWait("Still working");
      await waitUntil(() => transcript(delta, threadId).includes("Echo: Still working"), "recording after refusal");

      rmSync(denied);
      await second.client.prompt(`/delta-attach ${additional}`);
      await waitUntil(() => items().length === 2, "joined attachment");
      writeFileSync(join(additional, "note.txt"), "keep local edits\n");

      await waitUntil(() => existsSync(mountPidFile), "joined mount pid recorded");
      const beforePid = Number(readFileSync(mountPidFile, "utf8"));
      process.kill(beforePid, "SIGTERM");
      await second.waitForWidget([withUploadProgress("● Delta · Organization · Retrying file sync")]);
      await second.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
      const afterPid = Number(readFileSync(mountPidFile, "utf8"));
      expect(afterPid).not.toBe(beforePid);

      await second.client.prompt("/delta-pause");
      await second.waitForWidget([/^○ Delta · Paused(?: · https?:\/\/\S+)?$/]);
      expect(readFileSync(join(additional, "note.txt"), "utf8")).toBe("keep local edits\n");
      await second.client.prompt("/delta-resume");
      await second.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);

      writeFileSync(denied, "");
      await second.client.prompt("/delta-detach api");
      await waitUntil(
        () =>
          second
            .notices()
            .some((notice) => notice.includes("Couldn't remove") && notice.includes("only have view access")),
        "detach permission refusal",
      );
      expect(items()).toHaveLength(2);
      rmSync(denied);
      await second.client.prompt("/delta-detach api");
      await waitUntil(() => items().length === 1, "joined detach by name after remount");
      expect(readFileSync(join(additional, "note.txt"), "utf8")).toBe("keep local edits\n");
      expect(existsSync(header.cwd)).toBe(true);
    } finally {
      await second.stop();
      await first.stop();
    }
  });

  it("syncs an existing checkout attached after join and lets another joiner detach it", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "delta-pi-detach-")));
    tempDirs.push(dir);
    const repo = makeCheckout(dir);
    const api = makeCheckout(dir, "api");
    writeFileSync(join(api, "note.txt"), "api changes\n");
    const first = await startPi({ dir: repo, env: delta.env });
    const second = await startPi({ dir, env: delta.env });
    try {
      const { sessionId } = await first.client.getState();
      await first.client.prompt(share);
      await first.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
      const id = delta.listThreads().find((item) => item.external_id === sessionId)!.id;
      const items = () => threadStatus(delta, id, sessionId).worktrees.items!;
      const original = items()[0]!.reference;
      await second.client.prompt(`/delta-join ${id}`);
      await second.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
      await second.client.prompt(`/delta-attach ${api}`);
      await waitUntil(() => items().length === 2, "two repositories before joining");

      const attached = items().find((item) => item.reference !== original)!;
      const inventory = delta.runJson(["worktree", "list"]) as {
        worktrees: { reference: string; directories: { directory: string; state: string }[] }[];
      };
      expect(inventory.worktrees.find((item) => item.reference === attached.reference)?.directories).toContainEqual(
        expect.objectContaining({ directory: api, state: "mounted" }),
      );

      const thirdDir = realpathSync(mkdtempSync(join(tmpdir(), "delta-pi-observer-")));
      tempDirs.push(thirdDir);
      const third = await startPi({ dir: thirdDir, env: delta.env });
      try {
        await third.client.prompt(`/delta-join ${id}`);
        await third.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
        const { sessionFile } = await third.client.getState();
        const { cwd } = JSON.parse(readFileSync(sessionFile!, "utf8").split("\n", 1)[0]!) as { cwd: string };
        const name = readdirSync(cwd).find((name) => name.endsWith("api"))!;
        const note = join(cwd, name, "note.txt");
        expect(realpathSync(note)).not.toBe(join(api, "note.txt"));
        expect(readFileSync(note, "utf8")).toBe("api changes\n");
        writeFileSync(note, "edited by another joiner\n");
        await waitUntil(
          () => readFileSync(join(api, "note.txt"), "utf8") === "edited by another joiner\n",
          "edit synced to the original checkout",
        );
        await third.client.prompt(`/delta-detach ${name}`);
        await waitUntil(() => items().length === 1, "joined mount detached by name");
        expect(items()).toMatchObject([{ reference: original }]);
        expect(readFileSync(join(api, "note.txt"), "utf8")).toBe("edited by another joiner\n");
        expect(existsSync(cwd)).toBe(true);
      } finally {
        await third.stop();
      }
    } finally {
      await second.stop();
      await first.stop();
    }
  });

  it("reopens a paused joined checkout, recovers diverged edits on resume, and cleans up on active exit", async () => {
    const dirA = realpathSync(mkdtempSync(join(tmpdir(), "delta-pi-join-resume-a-")));
    const dirB = realpathSync(mkdtempSync(join(tmpdir(), "delta-pi-join-resume-b-")));
    tempDirs.push(dirA, dirB);
    const repo = makeCheckout(dirA);

    const first = await startPi({ dir: repo, env: delta.env });
    const originalNote = join(repo, "note.txt");
    let joinedSessionFile: string;
    let joinedCwd: string;
    let threadId: string;
    try {
      const { sessionId: firstSessionId } = await first.client.getState();
      await first.client.prompt(share);
      await first.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
      threadId = delta.listThreads().find((thread) => thread.external_id === firstSessionId)!.id;

      const second = await startPi({ dir: dirB, env: delta.env });
      try {
        await second.client.prompt(`/delta-join ${threadId}`);
        await second.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
        const joined = await second.client.getState();
        joinedSessionFile = joined.sessionFile!;
        joinedCwd = (JSON.parse(readFileSync(joinedSessionFile, "utf8").split("\n", 1)[0]!) as { cwd: string }).cwd;
        const joinedNote = join(joinedCwd, "note.txt");
        expect(readFileSync(joinedNote, "utf8")).toBe("initial content\n");
        await second.client.prompt("/delta-pause");
        await second.waitForWidget([/^○ Delta · Paused(?: · https?:\/\/\S+)?$/]);

        await waitUntil(() => {
          // Probe the mount before editing so a still-active actor can't capture the paused edit.
          const { stdout } = spawnSync(delta.env.DELTA_CLI!, ["--json", "add", joinedNote], {
            env: { ...process.env, ...delta.env },
            encoding: "utf8",
          });
          return (JSON.parse(stdout) as { error?: { code: string } }).error?.code === "worktree_checkout_inactive";
        }, "Delta to stop the joined checkout while Pi is still running");
        await second.client.promptAndWait("working while paused");
        expect(await second.client.getLastAssistantText()).toBe("Echo: working while paused");

        writeFileSync(joinedNote, "local edit while paused\n");
        writeFileSync(originalNote, "shared edit while paused\n");
        delta.runJson(["add", originalNote]);
        expect(readFileSync(joinedNote, "utf8")).toBe("local edit while paused\n");
      } finally {
        await second.stop();
      }

      const joinedNote = join(joinedCwd, "note.txt");
      const third = await startPi({ dir: dirB, env: delta.env });
      try {
        const switched = await third.client.switchSession(joinedSessionFile);
        expect(switched.cancelled).toBe(false);
        await third.waitForWidget([/^○ Delta · Paused(?: · https?:\/\/\S+)?$/]);
        expect(readFileSync(joinedNote, "utf8")).toBe("local edit while paused\n");
        await third.client.prompt("/delta-resume");
        await third.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
        expect(readFileSync(joinedNote, "utf8")).toBe("shared edit while paused\n");
        await waitUntil(
          () => fullThread(delta, threadId).buffer.includes("<local-changes-forked "),
          "Delta to report the joined checkout's recovery fork",
        );
        await waitUntil(
          () => readFileSync(joinedSessionFile, "utf8").includes("<local-changes-forked "),
          "joined Pi to receive the recovery report",
        );
        await third.client.promptAndWait("resumed joined turn");
        await waitUntil(
          () => transcript(delta, threadId).includes("Echo: resumed joined turn"),
          "resumed joined turn recorded",
        );
        writeFileSync(joinedNote, "last edit before exit\n");
      } finally {
        await third.stop();
      }
      await waitUntil(() => !existsSync(joinedCwd), "Delta to clean up the joined checkout after active exit");
      expect(readFileSync(originalNote, "utf8")).toBe("last edit before exit\n");

      const fourth = await startPi({ dir: dirB, env: delta.env });
      try {
        expect((await fourth.client.switchSession(joinedSessionFile)).cancelled).toBe(false);
        await fourth.waitForWidget([withUploadProgress("● Delta · Organization · Syncing")]);
        expect(readFileSync(joinedNote, "utf8")).toBe("last edit before exit\n");
      } finally {
        await fourth.stop();
      }
    } finally {
      await first.stop();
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

async function livePrompt(
  pi: PiHandle,
  delta: DeltaHandle,
  dir: string,
  thread: string,
  session: string,
  text: string,
) {
  const hold = join(dir, "hold-reply");
  const status = () => threadStatus(delta, thread, session).producer?.turn?.status;
  writeFileSync(hold, "");
  const pending = pi.client.promptAndWait(text);
  try {
    await waitUntil(() => status() === "running", "Pi to own the live turn");
  } finally {
    rmSync(hold);
    await pending;
  }
  await waitUntil(() => status() === "finished", "Pi to finish the live turn");
}

function threadStatus(delta: DeltaHandle, threadId: string, sessionId: string, source = "pi") {
  return delta.runJson(["thread", "status", threadId, "--source", source, "--external-id", sessionId]) as {
    thread_id: string;
    producer: { source: string; external_id: string; next_sequence: number; turn: { status: string } | null } | null;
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

function threadChildren(delta: DeltaHandle, root: string): { id: string }[] {
  return (delta.runJson(["thread", "tree", root]) as { threads: { id: string }[] }).threads.map(({ id }) => ({ id }));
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

function writeAppendGate(dir: string, realDelta: string) {
  const appending = join(dir, "parent-appending");
  const release = join(dir, "release-parent");
  const wrapper = join(dir, "delta-append-wrapper.sh");
  writeFileSync(
    wrapper,
    `#!/bin/sh
if [ "$2:$3" = "thread:append" ] && [ ! -f ${shellQuote(release)} ]; then
  : > ${shellQuote(appending)}
  while [ ! -f ${shellQuote(release)} ]; do sleep 0.05; done
fi
exec ${shellQuote(realDelta)} "$@"
`,
    { mode: 0o755 },
  );
  return { appending, release, wrapper };
}

function writeStallOnceWrapper(dir: string, pidFile: string, realDelta: string): string {
  const wrapperPath = join(dir, "delta-wrapper.sh");
  const script = `#!/bin/sh
if [ "$2:$3" = thread:create ] && [ ! -f ${shellQuote(pidFile)} ]; then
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

function appendFromCollaborator(
  delta: DeltaHandle,
  thread: string,
  sequence: number,
  update: RecordingUpdate | { sessionUpdate: "state_update"; state: "running" | "idle" },
): void {
  execFileSync(
    delta.env.DELTA_CLI!,
    [
      "--json",
      "thread",
      "append",
      thread,
      "--source",
      "claude-code",
      "--external-id",
      "watch-e2e",
      "--acknowledge",
      "local",
    ],
    {
      env: { ...process.env, ...delta.env },
      input: `${JSON.stringify({ schemaVersion: 1, sequence, turnSequence: 1, update })}\n`,
    },
  );
}

function withUploadProgress(status: string, activity = ""): RegExp {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = escape(status).replace(/Syncing/, "(?:Syncing|Uploading)");
  return new RegExp(`^${pattern}${escape(activity)}(?: · https?://\\S+)?$`);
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
