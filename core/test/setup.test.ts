import { expect, it, vi } from "vitest";
import { CliSetup } from "../runtime/setup.ts";
import type { SetupInteraction } from "../runtime/setup.ts";
import { DeltaCli } from "../runtime/cli.ts";
import type { ProcessOutput } from "../runtime/cli.ts";

it("rejects an outdated Delta on PATH without installing or retrying, then accepts its replacement", async () => {
  let max = 16;
  const run = vi.fn(async (args: string[]) => {
    if (args[0] === "/bin/sh" && !args[2]?.includes("--non-interactive")) return exited("path /bin/delta");
    expect(args).toEqual(["/bin/delta", "--json", "thread", "contract"]);
    return contract(8, max);
  });
  const setup = new CliSetup(run, "pi", false);
  const cli = new DeltaCli({
    source: "pi",
    producerName: "Pi",
    runProcess: run,
    resolveExecutable: () => setup.resolve(),
  });
  const result = await cli.listOrganizations();
  expect(result).toMatchObject({ ok: false, error: { retryable: false, code: "incompatible_cli" } });
  const prepared = await setup.prepare(interaction(), new AbortController().signal);
  expect(!prepared.ok && prepared.error).toContain("/delta-update");
  max = 17;
  run.mockClear();
  expect(await setup.resolve()).toBe("/bin/delta");
  expect(await setup.resolve()).toBe("/bin/delta");
  expect(run).toHaveBeenCalledTimes(2);
});

it("asks for an extension update if the configured CLI dropped contract 17", async () => {
  const setup = new CliSetup(async () => contract(18, 19), "pi", false, "/custom/delta");
  await expect(setup.resolve()).rejects.toThrow("pi update npm:@zed-industries/delta-pi");
});

it("ignores git-delta, never installs during discovery and shares an installation across commands", async () => {
  const installs: string[] = [];
  const setup = new CliSetup(
    async ([command, , script]) => {
      if (command === "/usr/bin/delta") return exited("git-delta", 1);
      if (command === "/opt/Delta App/delta")
        return script === "thread" ? contract(17, 18) : exited('{"status":"signed_in"}');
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
      if (command === "C:\\Delta\\delta.exe")
        return args.includes("contract") ? contract(8, 17) : exited('{"status":"signed_in"}');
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
      if (args.includes("contract")) return contract(17, 17);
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

function contract(min: number, max: number) {
  return exited(JSON.stringify({ operation: "contract", min, max }));
}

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
