import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startPi } from "./pi.ts";

it("shows the Delta bar during preparation and lets Pi keep working or cancel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "delta-pi-share-progress-"));
  const cli = join(dir, "delta");
  const release = join(dir, "release");
  writeFileSync(
    cli,
    `#!/bin/sh
set -eu
if [ "$2:$3" = auth:status ]; then
  echo '{"status":"signed_in"}'
  exit 0
fi
test "$2:$3" = org:list
while [ ! -f "\${0%/*}/release" ]; do sleep 0.05; done
printf '%s\\n' '{"organizations":[{"id":"org_demo","name":"Demo","current":true}]}'
`,
    { mode: 0o700 },
  );

  const pi = await startPi({ dir, env: { DELTA_CLI: cli } });
  try {
    expect(pi.widget()).toBeUndefined();
    await pi.client.prompt("/delta-share");
    await pi.waitForWidget(["◌ Delta · Preparing to share"], 2_000);
    expect(pi.widgetPlacement()).toBe("aboveEditor");
    await pi.client.promptAndWait("chat during preparation");
    expect(await pi.client.getLastAssistantText()).toBe("Echo: chat during preparation");

    await pi.client.prompt("/delta-pause");
    await pi.waitForWidget(undefined);
    expect(pi.notices()).toContain("Delta · Share cancelled.");

    writeFileSync(release, "");
    await pi.promptWithSelections("/delta-share", ["Cancel"]);
    await pi.waitForWidget(undefined);
  } finally {
    writeFileSync(release, "");
    await pi.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
