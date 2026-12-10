import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { env } from "node:process";

const home = env.PI_TEST_HOME;
if (!home) throw new Error("PI_TEST_HOME is required");

// The native Delta CLI must still resolve the same socket directory as the test app.
os.homedir = () => home;
syncBuiltinESMExports();
