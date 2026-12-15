import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startPi } from "./pi.ts";

it("offers an update without installing, then streams progress without blocking prompts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "delta-pi-update-"));
  const cli = join(dir, "delta");
  const log = join(dir, "commands");
  writeFileSync(
    cli,
    `#!/bin/sh
set -eu
dir=\${0%/*}
echo "$*" >> "$dir/commands"
case "$*" in
  "--json update --check") status=update_available ;;
  "--json update")
    echo '{"schema_version":1,"type":"progress","phase":"downloading","version":"1.1","percent":45}' >&2
    while [ ! -f "$dir/release" ]; do sleep 0.05; done
    status=updated ;;
  *) exit 2 ;;
esac
printf '{"schema_version":1,"status":"%s","current_version":"1.0","latest_version":"1.1","can_install":true,"message":"ok"}\\n' "$status"
`,
    { mode: 0o700 },
  );
  const pi = await startPi({ dir, env: { DELTA_CLI: cli } });
  try {
    await vi.waitFor(() => expect(readFileSync(log, "utf8")).toBe("--json update --check\n"), {
      timeout: 10_000,
    });
    expect(pi.widget("delta-update")).toBeUndefined();
    await pi.client.prompt("/delta-update");
    await vi.waitFor(() => expect(pi.widget("delta-update")?.[0]).toContain("Downloading Delta 1.1 · 45%"));
    await pi.client.prompt("/delta-update");
    await pi.client.promptAndWait("still working");
    expect(await pi.client.getLastAssistantText()).toBe("Echo: still working");
    writeFileSync(join(dir, "release"), "");
    await vi.waitFor(() => expect(pi.notices()).toContain("Delta · Updated to 1.1."));
    expect(pi.widget("delta-update")).toBeUndefined();
    expect(readFileSync(log, "utf8")).toBe("--json update --check\n--json update\n");
  } finally {
    writeFileSync(join(dir, "release"), "");
    await pi.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("requires confirmation to sign out and signs back in without sharing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "delta-pi-account-"));
  const cli = join(dir, "delta");
  const log = join(dir, "commands");
  writeFileSync(log, "");
  writeFileSync(
    cli,
    `#!/bin/sh
set -eu
test "$2" = auth || exit 2
echo "$*" >> "\${0%/*}/commands"
case "$2:$3" in
  auth:logout)
    while [ ! -f "\${0%/*}/release" ]; do sleep 0.05; done
    echo '{"status":"signed_out"}' ;;
  auth:status) echo '{"status":"signed_out"}'; exit 1 ;;
  auth:login) echo '{"status":"signed_in"}' ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  const pi = await startPi({ dir, env: { DELTA_CLI: cli } });
  try {
    await pi.promptWithSelections("/delta-logout", ["Not now"]);
    expect(readFileSync(log, "utf8")).toBe("");
    const logout = pi.promptWithSelections("/delta-logout", ["Sign out"]);
    try {
      await vi.waitFor(() => expect(pi.widget("delta-setup")).toEqual(["◌ Delta · Signing out…"]));
    } finally {
      writeFileSync(join(dir, "release"), "");
      await logout;
    }
    expect(pi.widget("delta-setup")).toBeUndefined();
    expect(pi.widget()).toBeUndefined();
    expect(pi.notices()).toContain("Delta · Signed out of Delta. Run /delta-login to sign back in.");
    await pi.promptWithSelections("/delta-login", ["Sign in"]);
    expect(pi.widget("delta-setup")).toBeUndefined();
    expect(pi.notices()).toContain("Delta · Signed in to Delta.");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      "--json auth logout",
      "--json auth status",
      "--json auth login --no-wait",
    ]);
  } finally {
    await pi.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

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
