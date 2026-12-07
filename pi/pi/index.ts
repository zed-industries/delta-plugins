import { execFile } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { producerId } from "../core/ids.ts";
import { createDeltaCli } from "../core/runtime/cli.ts";
import type { ProcessOutput, RunProcessOptions } from "../core/runtime/cli.ts";
import { DeltaPiSession } from "./session.ts";

export default function delta(pi: ExtensionAPI): void {
  const cli = createDeltaCli({
    source: "pi",
    runProcess,
    executable: process.env.DELTA_CLI,
  });

  let active: DeltaPiSession | null = null;

  pi.on("session_start", async (_event, ctx) => {
    await active?.close(ctx);
    active = await DeltaPiSession.start(cli, ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    await active?.close(ctx);
    active = null;
  });

  pi.registerCommand("delta-share", {
    description: "Share this Pi session to a Delta thread",
    handler: async (args, ctx) => {
      const visibility = args.trim() === "private" ? "private" : "org";
      active?.dispatch(
        {
          tag: "share",
          producerId: producerId(ctx.sessionManager.getSessionId()),
          visibility,
        },
        ctx,
      );
    },
  });

  pi.registerCommand("delta-pause", {
    description: "Pause Delta syncing for this Pi session",
    handler: async (_args, ctx) => {
      active?.dispatch({ tag: "pause" }, ctx);
    },
  });

  pi.registerCommand("delta-resume", {
    description: "Resume Delta syncing for this Pi session",
    handler: async (_args, ctx) => {
      active?.dispatch({ tag: "resume" }, ctx);
    },
  });
}

const MAX_BUFFER_BYTES = 1024 * 1024;

function runProcess(argv: string[], options: RunProcessOptions): Promise<ProcessOutput> {
  const [executable, ...args] = argv;
  if (executable === undefined) {
    return Promise.resolve({ tag: "failed", reason: "empty command" });
  }

  return new Promise((resolve) => {
    execFile(
      executable,
      args,
      {
        encoding: "utf8",
        timeout: options.timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        signal: options.signal,
        env: { ...process.env, ...options.env },
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ tag: "exited", exitCode: 0, stdout, stderr });
          return;
        }

        const code = errorCode(error);
        if (code === "ENOENT") {
          resolve({ tag: "not_found" });
          return;
        }

        if (error.name === "AbortError" || code === "ABORT_ERR") {
          resolve({ tag: "aborted" });
          return;
        }

        if (typeof error.code === "number") {
          resolve({ tag: "exited", exitCode: error.code, stdout, stderr });
          return;
        }

        resolve({ tag: "failed", reason: stderr.trim() || error.message });
      },
    );
  });
}

function errorCode(error: Error): string | null {
  const record = error as unknown as Record<string, unknown>;
  return typeof record.code === "string" ? record.code : null;
}
