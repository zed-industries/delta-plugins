import { execFileSync } from "node:child_process";
import fs, { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import fc from "fast-check";
import { expect, test, vi } from "vitest";
import { opId, producerId, threadId } from "../../core/ids.ts";
import { DeltaCli } from "../../core/runtime/cli.ts";
import { discoverCheckout, findOrCreateWorktreeRef } from "../pi/checkout.ts";
import * as sharing from "../pi/sharing.ts";

test("ancestor Git probes run in bounded batches even when one stalls", async () => {
  const cwd = await realpath(tmpdir());
  const directories = Array.from({ length: 9 }, (_, i) => join(cwd, `repo-${i}`));
  let resume!: () => void;
  const slow = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const probes = vi.spyOn(sharing, "gitCheckout").mockImplementation(async (root) => {
    if (root === directories[0]) {
      await slow;
    }
    return { root, common: join(root, ".git") };
  });
  try {
    const result = discoverCheckout(
      { cwd, isProjectTrusted: () => true },
      [{ id: producerId("parent"), branch: { tag: "root" }, cwd, directories }],
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(probes.mock.calls.length).toBeGreaterThan(2));
    expect(probes.mock.calls.length).toBeLessThanOrEqual(5);
    resume();
    expect(await result).toMatchObject({ ok: true, value: { directory: cwd } });
    expect(probes.mock.calls.map(([root]) => root)).toEqual([cwd, ...directories]);
  } finally {
    resume();
    probes.mockRestore();
  }
});

test("only policies of the child's Git repository can authorize a checkout, including on retries", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-policy-")));
  const signal = new AbortController().signal;
  try {
    const source = join(dir, "source");
    const child = join(dir, "linked");
    const other = join(dir, "other");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    git("init", "-q", source);
    git("init", "-q", other);
    git(
      "-C",
      source,
      "-c",
      "user.name=Pi",
      "-c",
      "user.email=pi@example.invalid",
      "commit",
      "--no-gpg-sign",
      "--allow-empty",
      "-qm",
      "base",
    );
    git("-C", source, "worktree", "add", "-q", "--detach", child);
    for (const root of [source, child, other]) {
      await mkdir(join(root, ".delta"));
    }
    const parent = { id: producerId("parent"), branch: { tag: "root" as const }, cwd: other, directories: [source] };
    const discover = async (root: string) => {
      const result = await discoverCheckout(
        { cwd: join(root, ".delta"), isProjectTrusted: () => true },
        [parent],
        signal,
      );
      if (!result.ok || !result.value) throw new Error("Expected checkout");
      return result.value;
    };
    const checkout = await discover(child);
    expect(checkout).toMatchObject({ directory: child, shared: null });
    expect([...checkout.identities.keys()]).toEqual([child, source]);
    expect((await discover(source)).shared).toBe(parent);
    const context = { cwd: child, isProjectTrusted: () => true };
    const absent = join(dir, "absent");
    expect(await discoverCheckout({ ...context, cwd: absent }, [parent], signal)).toMatchObject({
      ok: false,
      error: { retryable: false },
    });
    await rename(other, absent);
    expect(await discoverCheckout(context, [parent], signal)).toMatchObject({ ok: false, error: { retryable: true } });
    await rename(absent, other);
    expect(await discoverCheckout(context, [parent], signal)).toMatchObject({ ok: true, value: { directory: child } });
    const policy = fc.constantFrom(undefined, "allowed", "denied", "");
    const settings = async (root: string, organization: string | undefined) => {
      await writeFile(join(root, ".delta", "settings.json"), JSON.stringify({ threads: { organization } }));
    };
    let requests = 0;
    const cli = new DeltaCli({
      source: "pi",
      producerName: "Pi",
      runProcess: async () => {
        requests++;
        return {
          tag: "exited",
          exitCode: 0,
          stdout: JSON.stringify({ operation: "created", reference: "test" }),
          stderr: "",
        };
      },
    });
    const connect = () =>
      findOrCreateWorktreeRef(
        cli,
        {
          tag: "connect_checkout",
          threadId: threadId("child"),
          opId: opId(1),
          organizationId: "allowed",
          worktrees: [],
          ensureAttachment: false,
          checkout: { directory: child, reference: null },
        },
        { isProjectTrusted: () => true } as ExtensionContext,
        signal,
        checkout,
      );
    await fc.assert(
      fc.asyncProperty(policy, policy, policy, async (a, b, c) => {
        await Promise.all([settings(source, a), settings(child, b), settings(other, c)]);
        const before = requests;
        const result = await connect();
        const allowed = [a, b].every((org) => org === undefined || org === "allowed");
        expect(result.ok).toBe(allowed);
        if (!result.ok) {
          const offending = b === "denied" || b === "" ? child : source;
          expect(result.error.reason).toContain(join(offending, ".delta", "settings.json"));
        }
        expect(requests - before).toBe(allowed ? 1 : 0);
      }),
      { numRuns: 20 },
    );
    await settings(source, "allowed");
    const read = vi.spyOn(fs, "readFile").mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }));
    syncBuiltinESMExports();
    try {
      expect(await connect()).toMatchObject({ ok: false, error: { retryable: true } });
    } finally {
      read.mockRestore();
      syncBuiltinESMExports();
    }
    await writeFile(join(child, ".delta", "settings.json"), "{");
    expect(await connect()).toMatchObject({ ok: false, error: { retryable: false } });
    await settings(child, "allowed");
    expect(await connect()).toMatchObject({ ok: true });
    const before = requests;
    git("-C", source, "worktree", "move", child, join(dir, "old"));
    git("-C", source, "worktree", "add", "-q", "--detach", child);
    expect(await connect()).toMatchObject({ ok: false, error: { retryable: false } });
    expect(requests).toBe(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
