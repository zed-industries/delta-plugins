import { isNonEmptyString, isPositiveSafeInt, isRecord } from "../json.ts";
import type { Result } from "../thread.ts";
import type { ProducerSource, RunProcess } from "./cli.ts";
import { discoverUnix, discoverWindows, installUnix, installWindows } from "./install.ts";

const RECORDING_CONTRACT = 17;

export class CliContractError extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(message);
  }
}

export type SetupInteraction = {
  ask: (question: string, action: string) => Promise<boolean>;
  progress: (message: string | null, detail?: string) => void;
  open: (url: string) => Promise<boolean>;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

/** Discovery is safe for background callers. Only explicit commands call prepare. */
export class CliSetup {
  #path?: string;
  #discovery?: Promise<string | null>;
  #installation?: Promise<string>;

  constructor(
    private readonly run: RunProcess,
    private readonly source: ProducerSource,
    private readonly windows: boolean,
    private readonly override?: string,
  ) {}

  async resolve(): Promise<string | null> {
    if (this.#path) return this.#path;
    this.#discovery ??= this.#discover().finally(() => {
      this.#discovery = undefined;
    });
    const path = await this.#discovery;
    if (path) {
      this.#path = path;
    }
    return this.#path ?? null;
  }

  async resolveForUpdate(): Promise<string | null> {
    try {
      return await this.resolve();
    } catch (error) {
      if (error instanceof CliContractError) return error.path;
      throw error;
    }
  }

  invalidate(): void {
    this.#path = undefined;
  }

  async prepare(ui: SetupInteraction, signal: AbortSignal): Promise<Result<boolean, string>> {
    try {
      signal.throwIfAborted();
      let path = await this.resolve();
      signal.throwIfAborted();
      if (!path) {
        if (this.windows && !this.#installation) {
          const approved = await ui.ask(
            "Delta is not installed. Download and run the official Windows installer? It installs the Delta app and CLI and may ask for Windows administrator permission.",
            "Install Delta",
          );
          if (!approved) return { ok: true, value: false };
          signal.throwIfAborted();
        }
        // A running native installer owns its lock until it exits. Cancelling
        // the command stops our continuation, not the installer.
        ui.progress(
          this.windows ? "Installing Delta. Approve the Windows installer prompt if one appears…" : "Installing Delta…",
        );
        this.#installation ??= this.#install().finally(() => {
          this.#installation = undefined;
        });
        path = await this.#installation;
        signal.throwIfAborted();
        ui.progress(null);
      }
      const ready = await this.#authenticate(path, ui, signal);
      signal.throwIfAborted();
      return { ok: true, value: ready };
    } catch (error) {
      if (signal.aborted) return { ok: true, value: false };
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async #script(install: boolean): Promise<string> {
    const argv = this.windows
      ? [
          "powershell.exe",
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          install ? installWindows : discoverWindows,
        ]
      : ["/bin/sh", "-c", install ? installUnix : discoverUnix];
    const output = await this.run(argv, { timeoutMs: install ? 600_000 : 30_000 });
    if (output.tag === "exited" && output.exitCode === 0) return output.stdout.trim();
    const reason =
      output.tag === "exited"
        ? output.stderr.trim() || `exit ${output.exitCode}`
        : output.tag === "failed"
          ? output.reason
          : `couldn't run ${argv[0]}`;
    throw new Error(`${install ? "Delta installation failed" : "Couldn't locate Delta"}: ${reason}`);
  }

  #absolute(path: string): string {
    const absolute = this.windows ? /^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\)/i.test(path) : path.startsWith("/");
    if (!absolute || /[\r\n\0]/.test(path)) throw new Error("Delta setup returned an invalid executable path.");
    return path;
  }

  async #discover(): Promise<string | null> {
    if (this.override) return this.#probe(this.override);
    const candidates = await this.#script(false);
    const checked = new Set<string>();
    for (const line of candidates.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith("installed ")) return this.#probe(this.#absolute(line.slice(10)));
      if (!line.startsWith("path ")) throw new Error("Unexpected Delta CLI discovery output.");
      const path = this.#absolute(line.slice(5));
      if (checked.has(path)) continue;
      checked.add(path);
      // git-delta is also called "delta". Probe without starting the app.
      if (await this.#probe(path, "path")) return path;
    }
    return null;
  }

  async #probe(path: string, origin: "path" | "installed" = "installed"): Promise<string | null> {
    const probe = await this.run([path, "--json", "thread", "contract"], { timeoutMs: 30_000 });
    const contract = probe.tag === "exited" && probe.exitCode === 0 ? parseObject(probe.stdout) : null;
    if (
      contract?.operation !== "contract" ||
      !isPositiveSafeInt(contract.min) ||
      !isPositiveSafeInt(contract.max) ||
      contract.min > contract.max
    ) {
      if (origin === "path") return null;
      if (probe.tag === "failed") throw new Error(probe.reason);
      if (probe.tag === "not_found") {
        throw new CliContractError(path, `Couldn't find Delta at ${path}. Check the path or reinstall Delta.`);
      }
      throw new CliContractError(path, `Couldn't verify Delta at ${path}. Check the path or run /delta-update.`);
    }
    if (contract.max < RECORDING_CONTRACT) {
      throw new CliContractError(path, "This extension requires Delta 0.33.0 or newer. Run /delta-update.");
    }
    if (contract.min > RECORDING_CONTRACT) {
      const update = this.source === "pi" ? "Run pi update npm:@zed-industries/delta-pi." : "Update the Delta plugin.";
      throw new CliContractError(path, `This version of Delta requires a newer extension. ${update}`);
    }
    return path;
  }

  async #install(): Promise<string> {
    const output = await this.#script(true);
    const path = this.windows ? await this.#discover() : await this.#probe(this.#absolute(output));
    if (!path) throw new Error("Delta installation finished but its CLI could not be found.");
    this.#path = path;
    return path;
  }

  async #authenticate(path: string, ui: SetupInteraction, signal: AbortSignal): Promise<boolean> {
    const request = async (...args: string[]) => {
      signal.throwIfAborted();
      const output = await this.run([path, "--json", "auth", ...args], {
        env: { DELTA_CLI_INTEGRATION: this.source },
        signal,
        timeoutMs: args[0] === "wait" ? 16 * 60_000 : 60_000,
      });
      signal.throwIfAborted();
      if (output.tag !== "exited") {
        throw new Error(output.tag === "failed" ? output.reason : `Couldn't run Delta at ${path}.`);
      }
      const value = parseObject(output.stdout);
      if (isRecord(value?.error) && isNonEmptyString(value.error.message)) throw new Error(value.error.message);
      // Signed-out, denied, expired and cancelled are valid exit-1 responses.
      if (
        !value ||
        !isNonEmptyString(value.status) ||
        (output.exitCode !== 0 && (output.exitCode !== 1 || value.status === "signed_in" || value.status === "pending"))
      ) {
        throw new Error(`Delta auth ${args[0]} returned no valid status. Update Delta and retry.`);
      }
      return value;
    };

    let reply = await request("status");
    if (reply.status === "signed_out" || reply.status === "signing_in") {
      if (!(await ui.ask("Delta needs you to sign in before it can sync. Sign in with your browser?", "Sign in")))
        return false;
      signal.throwIfAborted();
      ui.progress("Signing in to Delta… Complete sign-in in your browser to continue.");
      reply = await request("login", "--no-wait");
      if (reply.status === "pending") {
        if (
          !isNonEmptyString(reply.login_id) ||
          !webUrl(reply.url) ||
          !isNonEmptyString(reply.expires_at) ||
          !Number.isFinite(Date.parse(reply.expires_at))
        )
          throw new Error("Delta returned an invalid sign-in link.");
        ui.progress(
          "Waiting for Delta sign-in…",
          `Finish signing in to Delta in your browser; this link expires at ${reply.expires_at}:\n${reply.url}`,
        );
        // The app owns the detached attempt. Never cancel it on another client's behalf.
        reply = await request("wait", reply.login_id);
      }
    }
    if (reply.status === "access_denied" && reply.reason === "terms_not_accepted") {
      ui.progress(null);
      const url = webUrl(reply.url) ? reply.url : "https://dashboard.zed.dev/delta-beta";
      if (
        !(await ui.ask(
          "Delta needs you to accept its terms before it can sync. Open them in your browser?",
          "Open the terms",
        ))
      )
        return false;
      signal.throwIfAborted();
      ui.progress("Waiting for you to accept Delta's terms…");
      const opened = await ui.open(url);
      signal.throwIfAborted();
      if (!opened) {
        ui.progress("Waiting for you to accept Delta's terms…", url);
      }
      for (let waited = 0; waited < 15 * 60_000; waited += 2_000) {
        await ui.sleep(2_000, signal);
        reply = await request("status");
        if (
          reply.status !== "signing_in" &&
          !(reply.status === "access_denied" && reply.reason === "terms_not_accepted")
        )
          break;
      }
    }
    switch (reply.status) {
      case "signed_in":
        return true;
      case "wrong_account":
        throw new Error("Switch to the correct account in Delta, then retry.");
      case "access_denied":
        throw new Error(
          [isNonEmptyString(reply.message) ? reply.message : "Delta access denied.", webUrl(reply.url) ? reply.url : ""]
            .join(" ")
            .trim(),
        );
      case "cancelled":
        return false;
      case "expired":
        throw new Error("Delta sign-in expired. Retry to sign in again.");
      case "signed_out":
        throw new Error("Delta signed out before sign-in finished. Retry to sign in again.");
      default:
        throw new Error("Delta couldn't confirm sign-in. Check your account in Delta, then retry.");
    }
  }
}

function parseObject(text: string) {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function webUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\/[^\s\p{Cc}]+$/iu.test(value);
}
