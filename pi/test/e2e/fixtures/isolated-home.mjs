import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import { env } from "node:process";

const home = env.PI_TEST_HOME;
if (!home) throw new Error("PI_TEST_HOME is required");

// The native Delta CLI must still resolve the same socket directory as the test app.
os.homedir = () => home;
if (env.PI_TEST_IO_LOG) {
  const snapshots = new Map();
  for (const key of ["open", "readFile", "rename"]) {
    const original = fs[key];
    fs[key] = (...args) => {
      const path = String(args[key === "rename" ? 1 : 0]);
      if (path.startsWith(home) && /\.(jsonl|sync|lock|json)$/.test(path)) {
        appendFileSync(env.PI_TEST_IO_LOG, `${key} ${path}\n`);
        if (key === "rename" && path.endsWith(".json")) {
          const json = readFileSync(args[0], "utf8");
          if (snapshots.get(path) === json) {
            appendFileSync(env.PI_TEST_IO_LOG, `duplicate ${path}\n`);
          }
          snapshots.set(path, json);
        }
      }
      return original(...args);
    };
  }
}
syncBuiltinESMExports();
