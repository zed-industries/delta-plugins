import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startPi } from "./pi.ts";

const contract = `if [ "$2:$3" = thread:contract ]; then echo '{"operation":"contract","min":8,"max":17}'; exit 0; fi`;

it("keeps join progress visible through a slow snapshot and clears it when the live watch takes over", async () => {
  const dir = mkdtempSync(join(tmpdir(), "delta-pi-join-progress-"));
  const cli = join(dir, "delta");
  writeFileSync(
    cli,
    `#!/bin/sh
${contract}
dir=\${0%/*}
case "$2:$3" in
  auth:status) echo '{"status":"signed_in"}' ;;
  thread:mount)
    printf '{"operation":"mounted","thread_id":"thread_demo","owner":"%s","directory":"%s","worktrees":[]}\\n' "$6" "$dir"
    exec sleep 60 ;;
  thread:watch)
    echo '{"type":"ready","thread_id":"thread_demo"}'
    if [ ! -f "$dir/started" ]; then
      touch "$dir/started"
      sleep 3.5
      echo '{"type":"item","item":{"kind":"user_message","id":"a","open":false,"content":{"text":"Slow history"}}}'
    else
      while [ ! -f "$dir/release" ]; do sleep 0.05; done
    fi
    echo '{"type":"live"}'
    exec sleep 60 ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  const pi = await startPi({ dir, env: { DELTA_CLI: cli } });
  try {
    const joinThread = pi.client.prompt("/delta-join thread_demo");
    await vi.waitFor(() => expect(pi.widget("delta-join")?.[0]).toContain("Loading thread history"), { timeout: 5000 });
    await joinThread;
    await pi.waitForWidget(["◌ Delta · Catching up on thread activity…"]);
    expect(pi.widget("delta-join")).toBeUndefined();
    expect(await pi.client.getMessages()).toContainEqual(
      expect.objectContaining({ content: "[Delta] Someone in Delta wrote:\n\nSlow history" }),
    );
    writeFileSync(join(dir, "release"), "");
    await pi.waitForWidget(["● Delta · Syncing (conversation)"]);
  } finally {
    writeFileSync(join(dir, "release"), "");
    await pi.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("shares privately by email, then invites on the same thread without blocking prompts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "delta-pi-invite-"));
  const cli = join(dir, "delta");
  const commands = () => readFileSync(join(dir, "commands"), "utf8").trim().split("\n");
  writeFileSync(
    cli,
    `#!/bin/sh
${contract}
set -eu
dir=\${0%/*}
case "$2:$3" in
  auth:status) echo '{"status":"signed_in"}' ;;
  org:list) echo '{"organizations":[{"id":"org_demo","name":"Demo","current":true}]}' ;;
  thread:create)
    echo "$*" >> "$dir/commands"
    echo '{"operation":"created","thread_id":"thread_demo","created":true}' ;;
  thread:invite)
    echo "$*" >> "$dir/commands"
    if [ "$6" = ada@example.com ]; then
      while [ ! -f "$dir/release" ]; do sleep 0.05; done
      echo '{"operation":"invited","thread_id":"thread_demo","results":[{"status":"invited","email":"ada@example.com"}]}'
    else
      echo '{"operation":"invited","thread_id":"thread_demo","results":[{"status":"invited","email":"bo@example.com"},{"status":"failed","email":"cy@example.com","reason":"already_member","message":"already a member"}]}'
    fi ;;
  thread:share) echo "$*" >> "$dir/commands"; exit 2 ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  const pi = await startPi({ dir, env: { DELTA_CLI: cli } });
  try {
    await pi.client.prompt("/delta-share org_demo organization ada@example.com");
    await vi.waitFor(() => expect(pi.notices()).toContainEqual(expect.stringContaining("Usage: /delta-share")));
    await pi.promptWithSelections("/delta-share", ["Use Demo", "Invite by email", "not-an-address"]);
    await vi.waitFor(() => expect(pi.notices()).toContain("Delta · Enter valid email addresses. Nothing was shared."));
    await pi.promptWithSelections("/delta-share ada@example.com", ["Use Demo"]);
    await vi.waitFor(() => expect(commands()).toHaveLength(2), { timeout: 5000 });
    await pi.client.promptAndWait("chat during invitation");
    expect(await pi.client.getLastAssistantText()).toBe("Echo: chat during invitation");
    writeFileSync(join(dir, "release"), "");
    await vi.waitFor(() => expect(pi.notices()).toContain("Delta · Invited ada@example.com."));

    await pi.client.prompt("/delta-share bo@example.com, cy@example.com;BO@example.com");
    await vi.waitFor(() =>
      expect(pi.notices()).toContain(
        "Delta · Invited bo@example.com. Couldn't invite cy@example.com: already a member",
      ),
    );
    expect(commands()).toEqual([
      expect.stringMatching(
        /^--json thread create --source pi --external-id \S+ --organization org_demo --visibility private$/,
      ),
      "--json thread invite thread_demo -- ada@example.com",
      "--json thread invite thread_demo -- bo@example.com cy@example.com",
    ]);
  } finally {
    writeFileSync(join(dir, "release"), "");
    await pi.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps prompts and /delta-update working when the CLI is too old, then retries setup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "delta-pi-contract-"));
  const cli = join(dir, "delta");
  writeFileSync(
    cli,
    `#!/bin/sh
updated=\${0%/*}/updated
case "$2:$3" in
  thread:contract)
    if [ -f "$updated" ]; then max=17; else max=16; fi
    printf '{"operation":"contract","min":8,"max":%s}\\n' "$max" ;;
  update:)
    touch "$updated"
    echo '{"schema_version":1,"status":"updated","current_version":"0.32.3","latest_version":"0.33.0","can_install":true}' ;;
  auth:status) echo '{"status":"signed_in"}' ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  const pi = await startPi({ dir, env: { DELTA_CLI: cli } });
  try {
    const warnings = () => pi.notices().filter((message) => message.includes("Run /delta-update"));
    await vi.waitFor(() => expect(warnings()).toHaveLength(1));
    await pi.client.prompt("/delta-login");
    expect(warnings()).toHaveLength(2);
    await pi.client.promptAndWait("still working");
    expect(await pi.client.getLastAssistantText()).toBe("Echo: still working");
    await pi.client.prompt("/delta-update");
    await vi.waitFor(() => expect(pi.notices()).toContain("Delta · Updated to 0.33.0."));
    await pi.client.prompt("/delta-login");
    expect(pi.notices()).toContain("Delta · Signed in to Delta.");
  } finally {
    await pi.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("offers an update without installing, then streams progress without blocking prompts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "delta-pi-update-"));
  const cli = join(dir, "delta");
  const log = join(dir, "commands");
  writeFileSync(
    cli,
    `#!/bin/sh
${contract}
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
${contract}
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
${contract}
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
