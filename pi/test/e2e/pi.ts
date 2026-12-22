import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from "@earendil-works/pi-coding-agent";

export type PiHandle = {
  client: RpcClient;
  promptWithSelections(prompt: string, selections: readonly string[]): Promise<void>;
  widget(key?: string): string[] | undefined;
  widgetPlacement(key?: string): "aboveEditor" | "belowEditor" | undefined;
  notices(): string[];
  waitForWidget(expected: readonly (string | RegExp)[] | undefined, timeoutMs?: number): Promise<void>;
  stop(signal?: "SIGKILL"): Promise<void>;
};

export type StartPiOptions = {
  dir: string;
  profile?: string;
  home?: string;
  env?: Record<string, string>;
  sessionFile?: string;
  forkFrom?: string;
  treeNavigation?: boolean;
  extraArgs?: string[];
  withoutDelta?: boolean;
  subagents?: boolean | "parent-only";
};

export function piLaunchOptions(options: StartPiOptions) {
  const sessionDir = join(options.profile ?? options.dir, "sessions");
  const agentDir = join(options.profile ?? options.dir, "agent");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  const args = ["-ne", "-e", FAUX_MODEL_PATH, "--session-dir", sessionDir, ...(options.extraArgs ?? [])];
  if (!options.withoutDelta) {
    args.push("-e", EXTENSION_PATH);
  }
  if (options.treeNavigation) {
    args.push("-e", join(import.meta.dirname, "fixtures", "tree-navigation.ts"));
  }
  if (options.subagents) {
    args.push("-e", fileURLToPath(import.meta.resolve("pi-subagents")));
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    const parentOnly = options.withoutDelta || options.subagents === "parent-only";
    const extensions = parentOnly ? [FAUX_MODEL_PATH] : [FAUX_MODEL_PATH, EXTENSION_PATH];
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions }));
    for (const name of ["worker", "leaf", "offline-worker"]) {
      const childExtension =
        name === "offline-worker" || parentOnly ? "" : `subagentOnlyExtensions: ${EXTENSION_PATH}\n`;
      writeFileSync(
        join(agentDir, "agents", `${name}.md`),
        `---\nname: ${name}\ndescription: Check recording\nmodel: faux/faux-1\nallowNestedSubagents: true\n${childExtension}---\nRun the test.\n`,
      );
    }
  }
  if (options.forkFrom !== undefined) {
    args.push("--fork", options.forkFrom);
  } else if (options.sessionFile !== undefined) {
    args.push("--session", options.sessionFile);
  }

  return {
    cliPath: PI_CLI_PATH,
    cwd: options.dir,
    provider: "faux",
    model: "faux-1",
    args,
    env: {
      ...options.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
    },
  };
}

export async function startPi(options: StartPiOptions): Promise<PiHandle> {
  const launch = piLaunchOptions(options);
  const client = new RpcClient({
    ...launch,
    env: {
      ...launch.env,
      NODE_OPTIONS: `${options.env?.NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? ""} --import=${ISOLATED_HOME_URL}`,
      PI_TEST_HOME: options.home ?? options.dir,
    },
  });

  const widgets = new Map<
    string,
    { lines: string[] | undefined; placement: "aboveEditor" | "belowEditor" | undefined }
  >();
  const notices: string[] = [];

  client.onEvent((event) => {
    const ui = asExtensionUiRequest(event);
    if (ui === null) return;

    if (ui.method === "setWidget") {
      widgets.set(ui.widgetKey, {
        lines: ui.widgetLines?.map(stripVTControlCharacters),
        placement: ui.widgetPlacement,
      });
    } else if (ui.method === "notify") {
      notices.push(ui.message);
    }
  });

  await client.start();

  return {
    client,
    promptWithSelections: (prompt, selections) => promptWithSelections(client, prompt, selections),
    widget: (key = "delta") => widgets.get(key)?.lines,
    widgetPlacement: (key = "delta") => widgets.get(key)?.placement,
    notices: () => [...notices],
    async waitForWidget(expected, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs;

      while (!linesEqual(widgets.get("delta")?.lines, expected)) {
        if (Date.now() >= deadline) {
          throw new Error(
            `Timed out waiting for widget ${JSON.stringify(expected?.map(String))} (got ${JSON.stringify(widgets.get("delta")?.lines)}, notices: ${JSON.stringify(notices)}, stderr: ${client.getStderr()})`,
          );
        }

        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
    async stop(signal) {
      if (signal === undefined) {
        await client.stop();
      } else {
        const child = rpcProcess(client);
        const exited = once(child, "exit");
        child.kill(signal);
        await exited;
      }
    },
  };
}

const PI_CLI_PATH = fileURLToPath(new URL("./cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const EXTENSION_PATH = join(import.meta.dirname, "..", "..", "pi", "index.ts");
const FAUX_MODEL_PATH = join(import.meta.dirname, "faux-model.ts");
const ISOLATED_HOME_URL = pathToFileURL(join(import.meta.dirname, "fixtures", "isolated-home.mjs")).href;

async function promptWithSelections(client: RpcClient, prompt: string, selections: readonly string[]): Promise<void> {
  // The pinned RpcClient emits dialog requests but doesn't expose a way to send replies.
  const input = rpcProcess(client).stdin;
  if (!input?.writable) throw new Error("Cannot write UI replies to Pi RPC");

  let index = 0;
  let problem: string | undefined;
  let finishSelections!: () => void;
  const answered = new Promise<void>((resolve) => {
    finishSelections = resolve;
    if (selections.length === 0) {
      resolve();
    }
  });
  const unsubscribe = client.onEvent((event) => {
    const request = asExtensionUiRequest(event);
    if (request?.method !== "select" && request?.method !== "input") return;

    const value = selections[index++];
    let reply: RpcExtensionUIResponse;
    if (value !== undefined && (request.method === "input" || request.options.includes(value))) {
      reply = { type: "extension_ui_response", id: request.id, value };
    } else {
      problem ??= `Unexpected Pi dialog "${request.title}": wanted ${JSON.stringify(value)}, got ${JSON.stringify(request.method === "select" ? request.options : "input")}`;
      reply = { type: "extension_ui_response", id: request.id, cancelled: true };
    }
    input.write(`${JSON.stringify(reply)}\n`);
    if (problem !== undefined || index === selections.length) {
      finishSelections();
    }
  });

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all([client.prompt(prompt), answered]),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`Timed out answering Pi dialogs for ${prompt}`)), 10_000);
      }),
    ]);
  } finally {
    unsubscribe();
    clearTimeout(timeout);
  }

  if (problem !== undefined) throw new Error(problem);
  if (index !== selections.length) {
    throw new Error(`Pi only showed ${index} of ${selections.length} expected dialogs for ${prompt}`);
  }
}

function rpcProcess(client: RpcClient): ChildProcess {
  const transport: unknown = client;
  if (typeof transport === "object" && transport !== null && "process" in transport) {
    if (transport.process instanceof ChildProcess) return transport.process;
  }
  throw new Error("Pi RPC process is not available");
}

function asExtensionUiRequest(event: unknown): RpcExtensionUIRequest | null {
  if (typeof event !== "object" || event === null) return null;
  if (!("type" in event) || event.type !== "extension_ui_request") return null;

  return event as RpcExtensionUIRequest;
}

function linesEqual(
  actual: readonly string[] | undefined,
  expected: readonly (string | RegExp)[] | undefined,
): boolean {
  if (actual === undefined || expected === undefined) return actual === expected;
  return (
    actual.length === expected.length &&
    expected.every((line, index) => (typeof line === "string" ? line === actual[index] : line.test(actual[index]!)))
  );
}
