import { isNonEmptyString, isRecord } from "../json.ts";
import type { ProcessOutput, ProducerSource, RunProcess } from "./cli.ts";

type UpdateResult =
  | { tag: "available"; version: string }
  | { tag: "current"; version: string }
  | { tag: "updated"; version: string; restart: boolean }
  | { tag: "unsupported"; message: string };

/** A check never follows an installer handoff, even from a malformed response. */
export async function checkUpdate(run: RunProcess, path: string, source: ProducerSource, signal: AbortSignal) {
  const result = readResult(
    await run([path, "--json", "update", "--check"], {
      env: { DELTA_CLI_INTEGRATION: source },
      signal,
      timeoutMs: 10_000,
    }),
  );
  return result.tag === "available" ? result.version : null;
}

export async function installUpdate(
  run: RunProcess,
  path: string,
  source: ProducerSource,
  windows: boolean,
  progress: (message: string) => void,
): Promise<UpdateResult> {
  const options = {
    env: { DELTA_CLI_INTEGRATION: source },
    onStderrLine(line: string) {
      const event = parse(line);
      if (event?.schema_version !== 1) return;
      if (event.type === "action_required" && isNonEmptyString(event.message)) {
        progress(event.message);
        return;
      }
      if (event.type !== "progress") return;
      const version = isNonEmptyString(event.version) ? ` ${event.version}` : "";
      switch (event.phase) {
        case "checking":
          return progress("Checking for updates…");
        case "downloading": {
          const percent = typeof event.percent === "number" ? ` · ${event.percent}%` : "…";
          return progress(`Downloading Delta${version}${percent}`);
        }
        case "preparing":
          return progress(`Preparing Delta${version}…`);
        case "installing":
          return progress(`Installing Delta${version}…`);
      }
    },
  };
  const args = [path, "--json", "update"];
  if (windows) {
    args.push("--download-only");
  }
  const result = readResult(await run(args, { ...options, timeoutMs: 600_000 }));
  if (result.tag !== "installer") return result;
  if (!windows) throw new Error("Unexpected Windows installer response.");

  // The helper replaces the CLI after it exits. Don't kill a running installer.
  const installed = readResult(await run(result.argv, options));
  if (installed.tag !== "updated") throw new Error("The Delta installer didn't confirm the update.");
  return installed;
}

function readResult(output: ProcessOutput): UpdateResult | { tag: "installer"; argv: string[] } {
  if (output.tag === "failed") throw new Error(output.reason);
  if (output.tag !== "exited")
    throw new Error(output.tag === "not_found" ? "Delta executable not found." : "Update cancelled.");
  const value = parse(output.stdout);
  if (isRecord(value?.error)) {
    if (value.error.code === "app_working")
      throw new Error("Delta is running agent work. Nothing was stopped. Try again when it finishes.");
    if (isNonEmptyString(value.error.message)) throw new Error(value.error.message);
  }
  if (output.exitCode !== 0) throw new Error(`Delta exited without an update result (exit ${output.exitCode}).`);
  if (
    value?.schema_version === 1 &&
    typeof value.can_install === "boolean" &&
    isNonEmptyString(value.current_version)
  ) {
    const version = value.latest_version;
    if (value.status === "up_to_date") return { tag: "current", version: value.current_version };
    if (
      (value.status === "unsupported" || (value.status === "update_available" && !value.can_install)) &&
      isNonEmptyString(value.message)
    )
      return { tag: "unsupported", message: value.message };
    if (value.can_install && isNonEmptyString(version)) {
      if (value.status === "update_available") return { tag: "available", version };
      if (value.status === "updated") return { tag: "updated", version, restart: value.restart_required === true };
      const argv = value.install_argv;
      if (value.status === "install_ready" && Array.isArray(argv) && argv.length && argv.every(isNonEmptyString))
        return { tag: "installer", argv };
    }
  }
  throw new Error("Unexpected Delta update response.");
}

function parse(line: string) {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}
