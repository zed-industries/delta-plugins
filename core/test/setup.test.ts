import { expect, it, vi } from "vitest";
import { CliSetup } from "../runtime/setup.ts";
import type { SetupInteraction } from "../runtime/setup.ts";
import type { ProcessOutput } from "../runtime/cli.ts";

it("ignores git-delta, never installs during discovery and shares an installation across commands", async () => {
  const installs: string[] = [];
  const setup = new CliSetup(
    async ([command, , script]) => {
      if (command === "/usr/bin/delta") return exited("git-delta", 1);
      if (command === "/opt/Delta App/delta") return exited('{"status":"signed_in"}');
      if (script?.includes("--non-interactive")) {
        installs.push(script);
        return exited("/opt/Delta App/delta\n");
      }
      return exited("path /usr/bin/delta\n");
    },
    "pi",
    false,
  );
  expect(await setup.resolve()).toBeNull();
  expect(installs).toHaveLength(0);
  const prepare = () => setup.prepare(interaction(), new AbortController().signal);
  expect(await Promise.all([prepare(), prepare()])).toEqual([
    { ok: true, value: true },
    { ok: true, value: true },
  ]);
  expect(installs).toHaveLength(1);
  expect(await setup.resolve()).toBe("/opt/Delta App/delta");
});

it("requires Windows consent, retries failed installs and rediscovers the registered executable", async () => {
  let attempts = 0;
  const setup = new CliSetup(
    async ([command, ...args]) => {
      if (command === "C:\\Delta\\delta.exe") return exited('{"status":"signed_in"}');
      if (args.at(-1)?.includes("Start-Process")) {
        attempts++;
        return attempts === 1 ? { tag: "failed", reason: "offline" } : exited("");
      }
      return exited(attempts === 2 ? "installed C:\\Delta\\delta.exe\r\n" : "");
    },
    "claude-code",
    true,
  );
  const ui = interaction();
  const prepare = () => setup.prepare(ui, new AbortController().signal);
  ui.ask.mockResolvedValueOnce(false);
  expect(await prepare()).toEqual({ ok: true, value: false });
  expect(attempts).toBe(0);
  expect(await prepare()).toEqual({ ok: false, error: "Delta installation failed: offline" });
  expect(await prepare()).toEqual({ ok: true, value: true });
});

it("stops terms polling on cancellation and never starts another login", async () => {
  const controller = new AbortController();
  const calls: string[][] = [];
  const setup = new CliSetup(
    async (args) => {
      calls.push(args);
      return exited('{"status":"access_denied","reason":"terms_not_accepted","url":"https://example.org/terms"}', 1);
    },
    "pi",
    false,
    "delta",
  );
  const ui = interaction();
  ui.sleep.mockImplementationOnce(async () => controller.abort());
  expect(await setup.prepare(ui, controller.signal)).toEqual({ ok: true, value: false });
  expect(ui.open).toHaveBeenCalledWith("https://example.org/terms");
  expect(calls).toEqual([["delta", "--json", "auth", "status"]]);
});

function exited(stdout: string, exitCode = 0): ProcessOutput {
  return { tag: "exited", stdout, stderr: "", exitCode };
}

function interaction() {
  return {
    ask: vi.fn(async () => true),
    progress: vi.fn(),
    open: vi.fn(async () => true),
    sleep: vi.fn(async () => {}),
  } satisfies SetupInteraction;
}
