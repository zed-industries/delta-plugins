import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export type DeltaOrganization = { id: string; name: string; current: boolean };

export type ThreadListEntry = {
  id: string;
  name: string;
  external_id?: string;
};

export type DeltaHandle = {
  env: Record<string, string>;
  runJson(args: string[]): unknown;
  currentOrganization(): DeltaOrganization;
  listThreads(): ThreadListEntry[];
  stop(): Promise<void>;
};

export async function startDelta(): Promise<DeltaHandle> {
  const cli = process.env.DELTA_CLI;
  if (cli === undefined || cli.length === 0) {
    throw new Error(
      "DELTA_CLI must point to a mock-auth Delta CLI binary (build in delta with: corgi build -p delta --bins --features mock-auth)",
    );
  }

  if (process.env.DELTA_DATABASE_DIR !== undefined) {
    const env = mockEnv(cli, process.env.DELTA_DATABASE_DIR);
    verifyMockAuth(env);
    return {
      env,
      runJson: (args) => runDeltaJson(env, args),
      currentOrganization: () => currentOrganization(env),
      listThreads: () => runDeltaJson(env, ["thread", "list"]) as ThreadListEntry[],
      stop: async () => {},
    };
  }

  const app = join(dirname(cli), process.platform === "win32" ? "delta-app.exe" : "delta-app");
  if (!existsSync(app)) {
    throw new Error(`Expected mock-auth delta-app beside DELTA_CLI at ${app}`);
  }

  const rootDir = mkdtempSync(join(tmpdir(), "delta-pi-e2e-db-"));
  mkdirSync(join(rootDir, MOCK_USER_ID), { recursive: true });
  writeFileSync(join(rootDir, "current-user"), `${MOCK_USER_ID}\n`);

  const env = mockEnv(cli, rootDir);
  const child = spawn(app, ["--database-dir", rootDir, "--no-window", "--stdin-lease"], {
    env: childEnv(env),
    stdio: ["pipe", "ignore", "pipe"],
  });

  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });

  try {
    await waitForMockAuth(rootDir, env, child, () => stderr);
  } catch (error) {
    await stopChild(child);
    rmSync(rootDir, { recursive: true, force: true });
    throw error;
  }

  return {
    env,
    runJson: (args) => runDeltaJson(env, args),
    currentOrganization: () => currentOrganization(env),
    listThreads: () => runDeltaJson(env, ["thread", "list"]) as ThreadListEntry[],
    async stop() {
      await stopChild(child);
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

// `mock_auth::user_for_index(0)` in Delta (`MOCK_AUTH=0`).
const MOCK_USER_ID = "user_00000000000000000000000000";
const OFFLINE_URL = "http://127.0.0.1:1";

function mockEnv(cli: string, databaseDir: string): Record<string, string> {
  const remoteUrl = process.env.DELTA_REMOTE_URL ?? OFFLINE_URL;
  if (!["127.0.0.1", "[::1]", "localhost"].includes(new URL(remoteUrl).hostname)) {
    throw new Error("E2E publication requires a loopback mock-auth Delta server");
  }

  return {
    DELTA_CLI: cli,
    DELTA_DATABASE_DIR: databaseDir,
    MOCK_AUTH: "0",
    DELTA_ENABLE_ENROUTE_GIT: "0",
    DELTA_REMOTE_URL: remoteUrl,
    DELTA_AUTH: OFFLINE_URL,
  };
}

function childEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  delete env.DELTA_IMPERSONATE;
  return env;
}

function runDeltaJson(env: Record<string, string>, args: string[]): unknown {
  const stdout = execFileSync(env.DELTA_CLI!, ["--json", ...args], {
    encoding: "utf8",
    env: childEnv(env),
  });

  return JSON.parse(stdout);
}

function currentOrganization(env: Record<string, string>): DeltaOrganization {
  const { organizations } = runDeltaJson(env, ["org", "list"]) as { organizations: DeltaOrganization[] };
  const current = organizations.find((organization) => organization.current);
  if (current === undefined) throw new Error("The mock-auth Delta app has no current organization");
  return current;
}

function verifyMockAuth(env: Record<string, string>): void {
  const auth = runDeltaJson(env, ["auth", "status"]) as { status?: string; account?: { account_id?: string } };
  if (auth.status !== "signed_in" || auth.account?.account_id !== MOCK_USER_ID) {
    throw new Error(`Expected ${MOCK_USER_ID} from a mock-auth Delta app, got ${JSON.stringify(auth)}`);
  }
}

async function waitForMockAuth(
  rootDir: string,
  env: Record<string, string>,
  child: ChildProcess,
  getStderr: () => string,
): Promise<void> {
  const deadline = Date.now() + 20_000;
  const dbPath = join(rootDir, MOCK_USER_ID, "data.sqlite");

  // Wait for our spawned delta-app to open its database so the probe CLI connects to it
  // instead of racing to spawn a second daemon.
  while (!existsSync(dbPath)) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`delta-app exited early (code=${child.exitCode}, signal=${child.signalCode}): ${getStderr()}`);
    }

    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for mock-auth delta-app to initialize: ${getStderr()}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`delta-app exited early (code=${child.exitCode}, signal=${child.signalCode}): ${getStderr()}`);
    }

    try {
      verifyMockAuth(env);
      return;
    } catch (error: unknown) {
      if (error instanceof Error && error.message.startsWith("Expected")) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  throw new Error(`Timed out waiting for mock-auth delta-app to start: ${getStderr()}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;

  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });

  child.stdin?.end();
  child.kill("SIGTERM");
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
  }, 5_000);

  await exited;
  clearTimeout(timer);
}
