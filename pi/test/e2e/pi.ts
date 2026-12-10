import { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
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
  stop(): Promise<void>;
};

export type StartPiOptions = {
  dir: string;
  env?: Record<string, string>;
  sessionFile?: string;
  forkFrom?: string;
  treeNavigation?: boolean;
  withoutDelta?: boolean;
};

export async function startPi(options: StartPiOptions): Promise<PiHandle> {
  const sessionDir = join(options.dir, "sessions");
  const agentDir = join(options.dir, "agent");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  const args = ["-ne", "-e", FAUX_MODEL_PATH, "--session-dir", sessionDir];
  if (!options.withoutDelta) {
    args.push("-e", EXTENSION_PATH);
  }
  if (options.treeNavigation) {
    args.push("-e", join(import.meta.dirname, "fixtures", "tree-navigation.ts"));
  }
  if (options.forkFrom !== undefined) {
    args.push("--fork", options.forkFrom);
  } else if (options.sessionFile !== undefined) {
    args.push("--session", options.sessionFile);
  }

  const client = new RpcClient({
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
    stop: () => client.stop(),
  };
}

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const PI_CLI_PATH = join(REPO_ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
const EXTENSION_PATH = join(REPO_ROOT, "pi", "index.ts");
const FAUX_MODEL_PATH = join(import.meta.dirname, "faux-model.ts");

async function promptWithSelections(client: RpcClient, prompt: string, selections: readonly string[]): Promise<void> {
  // The pinned RpcClient emits dialog requests but doesn't expose a way to send replies.
  const transport: unknown = client;
  if (
    typeof transport !== "object" ||
    transport === null ||
    !("process" in transport) ||
    !(transport.process instanceof ChildProcess) ||
    !transport.process.stdin?.writable
  ) {
    throw new Error("Cannot write UI replies to Pi RPC");
  }

  const input = transport.process.stdin;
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
    if (request?.method !== "select") return;

    const value = selections[index++];
    let reply: RpcExtensionUIResponse;
    if (value !== undefined && request.options.includes(value)) {
      reply = { type: "extension_ui_response", id: request.id, value };
    } else {
      problem ??= `Unexpected Pi picker "${request.title}": wanted ${JSON.stringify(value)}, got ${JSON.stringify(request.options)}`;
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
