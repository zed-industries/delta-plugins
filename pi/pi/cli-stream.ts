import { spawn } from "node:child_process";
import type { ProcessOutput, StartCliStream } from "../../core/runtime/cli.ts";

const CAPTURE_LIMIT = 64 * 1024;
// Bound each line independently so an oversized snapshot frame cannot block the rest of the stream.
const FRAME_LIMIT = 256 * 1024;

export const startCliStream: StartCliStream = ([executable, ...args], { env, signal, startupTimeoutMs, onLine }) => {
  const deadline = new AbortController();
  const timer = startupTimeoutMs === undefined ? undefined : setTimeout(() => deadline.abort(), startupTimeoutMs);
  timer?.unref();
  const child = spawn(executable!, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
    signal: AbortSignal.any([signal, deadline.signal]),
  });

  let stdout = "";
  let stderr = "";
  let buffered: string | null = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-CAPTURE_LIMIT);
  });
  const exited = new Promise<ProcessOutput>((resolve) => {
    let failure: ProcessOutput | null = null;
    child.on("error", (error: NodeJS.ErrnoException) => {
      failure =
        error.code === "ENOENT"
          ? { tag: "not_found" }
          : signal.aborted
            ? { tag: "aborted" }
            : {
                tag: "failed",
                reason: deadline.signal.aborted ? "Delta did not start streaming in time." : error.message,
              };
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      if (buffered) {
        onLine?.(buffered);
      }
      resolve(failure ?? { tag: "exited", exitCode, stdout, stderr });
    });
  });

  const firstLine = new Promise<string>((resolve) => {
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (onLine === undefined && stdout.length < CAPTURE_LIMIT) {
        stdout = (stdout + chunk).slice(0, CAPTURE_LIMIT);
      }
      for (let offset = 0; offset < chunk.length;) {
        const newline = chunk.indexOf("\n", offset);
        const end = newline === -1 ? chunk.length : newline;

        if (buffered !== null) {
          buffered = buffered.length + end - offset <= FRAME_LIMIT ? buffered + chunk.slice(offset, end) : null;
        }
        if (newline === -1) break;

        const line = buffered;
        buffered = "";
        resolve(line ?? "");
        if (line !== null) {
          clearTimeout(timer);
          onLine?.(line);
        }
        offset = end + 1;
      }
    });
    void exited.then(() => resolve(stdout));
  });
  return { firstLine, exited };
};
