import { expect, test } from "vitest";
import { startCliStream } from "../pi/cli-stream.ts";

test("drains oversized frames and resumes at the next newline", async () => {
  const lines: string[] = [];
  const cli = startCliStream(
    [
      process.execPath,
      "-e",
      `process.stdout.write('ready\\n');
       process.stdout.write('x'.repeat(1024 * 1024));
       process.stdout.write('\\nlive\\n');`,
    ],
    {
      env: {},
      signal: AbortSignal.timeout(5_000),
      onLine: (line) => lines.push(line),
    },
  );
  expect(await cli.firstLine).toBe("ready");
  expect(await cli.exited).toMatchObject({ tag: "exited", exitCode: 0 });
  expect(lines).toEqual(["ready", "live"]);
});
