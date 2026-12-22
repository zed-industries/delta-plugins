import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { AgentSessionEvent, RpcExtensionUIRequest, RpcResponse } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { tryLockFile } from "../pi/file-lock.ts";
import { piLaunchOptions } from "./e2e/pi.ts";

it("loads Delta, releases the session lock on crash and accepts prompts under contention", async () => {
  const dir = await mkdtemp(join(tmpdir(), "delta-pi-"));
  const sessionFile = join(dir, "session.jsonl");
  const id = randomUUID();
  const lockPath = join(dir, ".pi", "delta", "locks", `${id}.lock`);
  try {
    const header = { type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: dir };
    await writeFile(sessionFile, JSON.stringify(header) + "\n");
    await runTurn("owner");
    const lock = await tryLockFile(lockPath);
    if (!lock) throw new Error("Pi's session lock survived SIGKILL");
    try {
      await runTurn("contender");
    } finally {
      await lock.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  async function runTurn(role: "owner" | "contender") {
    // RpcClient always spawns node. Launch the same fixtures directly so the
    // process we kill is the one running the extension, including on Windows.
    const { cliPath, args, env, provider, model } = piLaunchOptions({ dir, sessionFile });
    const executable = process.env.PI_TEST_EXECUTABLE;
    if (!executable) {
      args.unshift(cliPath);
    }
    args.push("--mode", "rpc", "--provider", provider, "--model", model);
    const pi = spawn(executable || process.execPath, args, {
      cwd: dir,
      env: { ...process.env, ...env, HOME: dir, USERPROFILE: dir, DELTA_CLI: join(dir, "no-delta") },
      stdio: ["pipe", "pipe", "inherit"],
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    const exited = once(pi, "exit");
    const notices: string[] = [];
    try {
      const lines = createInterface({ input: pi.stdout });
      pi.stdin.write('{"type":"get_commands"}\n');
      for await (const line of lines) {
        const event = JSON.parse(line) as AgentSessionEvent | RpcExtensionUIRequest | RpcResponse;
        if (event.type === "extension_ui_request" && event.method === "notify") {
          notices.push(event.message);
        } else if (event.type === "response") {
          if (!event.success) throw new Error(event.error);
          if (event.command !== "get_commands") continue;
          expect(event.data.commands.map((command) => command.name)).toContain("delta-share");
          pi.stdin.write(JSON.stringify({ type: "prompt", message: role }) + "\n");
        } else if (event.type === "message_end" && event.message.role === "assistant") {
          expect(event.message.content).toContainEqual(expect.objectContaining({ text: `Echo: ${role}` }));
          if (role === "owner") {
            expect(await tryLockFile(lockPath), notices.join("\n")).toBeNull();
          } else {
            expect(notices.join("\n")).toContain("open in another Pi window");
          }
          return;
        }
      }
      throw new Error(`Pi exited before replying: ${notices.join("\n")}`);
    } finally {
      pi.kill("SIGKILL");
      await exited;
    }
  }
}, 35_000);
