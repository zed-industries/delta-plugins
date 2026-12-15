import { expect, it, vi } from "vitest";
import type { RunProcess } from "../runtime/cli.ts";
import { checkUpdate, installUpdate } from "../runtime/update.ts";

const result = (status: string, fields: object = {}) => ({
  tag: "exited" as const,
  exitCode: 0,
  stderr: "",
  stdout: JSON.stringify({
    schema_version: 1,
    status,
    current_version: "1",
    latest_version: "2",
    can_install: true,
    message: "Use the package manager.",
    ...fields,
  }),
});

it("only runs the Windows helper after an explicit download and waits for its result", async () => {
  const ready = result("install_ready", { install_argv: ["installer.exe", "path with spaces"] });
  const run = vi.fn<RunProcess>().mockResolvedValue(ready);
  expect(await checkUpdate(run, "delta", "pi", new AbortController().signal)).toBeNull();
  expect(run).toHaveBeenCalledTimes(1);
  await expect(installUpdate(run, "delta", "pi", false, vi.fn())).rejects.toThrow("Unexpected Windows");
  expect(run).toHaveBeenCalledTimes(2);
  run.mockResolvedValueOnce(ready).mockResolvedValueOnce(result("updated", { restart_required: true }));
  expect(await installUpdate(run, "delta", "pi", true, vi.fn())).toEqual({
    tag: "updated",
    version: "2",
    restart: true,
  });
  expect(run.mock.calls.slice(2).map(([args]) => args)).toEqual([
    ["delta", "--json", "update", "--download-only"],
    ["installer.exe", "path with spaces"],
  ]);
});

it("does not advertise an update the CLI can't install", async () => {
  const run = vi.fn<RunProcess>().mockResolvedValue(result("update_available", { can_install: false }));
  expect(await checkUpdate(run, "delta", "pi", new AbortController().signal)).toBeNull();
  expect(await installUpdate(run, "delta", "pi", false, vi.fn())).toEqual({
    tag: "unsupported",
    message: "Use the package manager.",
  });
});
