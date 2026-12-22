import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { producerId, threadId } from "../../core/ids.ts";
import { DeltaCli } from "../../core/runtime/cli.ts";
import type { RemoteMessage } from "../../core/thread.ts";
import { prepareDeltaContext } from "../pi/context.ts";
import { registerRemoteContext } from "../pi/remote-context.ts";
import { REMOTE_MESSAGE_TYPE, remoteSessionMessage } from "../pi/remote.ts";

test("watch comments identify browser targets and clipped tool blocks point to the original item", async () => {
  const { session, requests, close } = await setup();
  try {
    const comment = (id: string) => ({
      type: "comment",
      comment: {
        id,
        chain: id,
        agent: false,
        text: "Autofocus this input.",
        target: {
          kind: "browser",
          source: "https://example.test/login",
          element_label: id,
          selector: `input[name=${id}]`,
          screenshot_image_key: "delta-img://private",
        },
      },
    });
    const edit = (id: string, text: string) => ({
      type: "item",
      item: {
        id,
        kind: "tool_call",
        open: false,
        content: {
          title: "Edit",
          status: "completed",
          content: [
            { type: "content", content: { type: "text", text } },
            { type: "diff", patch: { text: "-before\n+after" } },
          ],
        },
      },
    });
    const thread = threadId("thread_test");
    const messages: RemoteMessage[] = [];
    const cli = new DeltaCli({ source: "pi", producerName: "Pi", runProcess: async () => ({ tag: "aborted" }) });
    await cli.watchThread(
      thread,
      producerId("pi"),
      (_, { onLine }) => {
        for (const frame of [
          { type: "ready", thread_id: thread },
          comment("email"),
          edit("complete", "a".repeat(11_900)),
          { type: "live" },
          comment("password"),
          edit("separator", "b".repeat(11_998)),
          edit("exact", "c".repeat(12_000)),
          edit("partial", "d".repeat(11_999) + "🦀"),
        ]) {
          onLine?.(JSON.stringify(frame));
        }
        return { firstLine: Promise.resolve(""), exited: Promise.resolve({ tag: "aborted" }) };
      },
      new AbortController().signal,
      (update) => {
        if (update.tag === "remote_message") {
          messages.push(update.message);
        }
      },
    );
    for (const message of messages) {
      await session.sendCustomMessage(remoteSessionMessage(message, thread, session.sessionManager, true), {
        triggerTurn: false,
      });
    }
    await session.prompt("review");
    const prompt = requests[0]!.join(" ");
    expect(prompt).toContain("https://example.test/login");
    expect(prompt).toContain("Selector: input[name=email]");
    expect(prompt).toContain("Selector: input[name=password]");
    expect(prompt).not.toContain("delta-img://");
    expect(prompt.match(/\+after/g)).toHaveLength(1);
    expect(prompt.match(/Truncated: exceeds Delta's size limit/g)).toHaveLength(3);
    expect(prompt).not.toContain("\\ud83e");
    expect(prompt).toContain("Activity shortened. First: separator");
  } finally {
    await close();
  }
});

test("later backlogs and tool continuations preserve the remote prefix actually sent to Pi", async () => {
  const { session, requests, send, close } = await setup();
  try {
    await send("Keep this instruction.");
    await send("Private reasoning", { style: "thinking" });
    await send("Read file (completed)\n\n" + "output".repeat(4_000), { output: {} });
    await send("Keep this reply.");
    await session.prompt("use a tool");
    const first = requests[0]!;
    expect(first.join(" ")).toContain("Keep this instruction.");
    expect(first.join(" ")).not.toContain("Private reasoning");
    expect(first.join(" ")).toContain("Read file (completed)");
    expect(first.join(" ")).toContain("[... tool result truncated ...]");
    expect(first.join(" ")).toContain("Keep this reply.");
    expect(first.join(" ")).toContain("Activity shortened. First: 2");
    expect(first.join(" ")).not.toContain("Resumes:");
    expect(first.join(" ")).not.toContain("thread_test");
    expect(requests[1]!.slice(0, first.length)).toEqual(first);

    await send("discard".repeat(50_000));
    await send("New reasoning", { style: "thinking" });
    await send("Latest remote instruction.", { style: "user" });
    await session.prompt("next local prompt");
    const next = requests[2]!;
    expect(next.slice(0, requests[1]!.length)).toEqual(requests[1]);
    expect(next.join(" ")).not.toContain("discard");
    expect(next.join(" ")).toContain("First: 4");
    expect(next.join(" ")).toContain("1 transcript item omitted");
    expect(next.join(" ")).toContain("Resumes: 6");
    expect(next.join(" ").match(/Activity shortened/g)).toHaveLength(2);
    expect(next.join(" ")).not.toContain("New reasoning");
    expect(next.join(" ")).toContain("Latest remote instruction.");
    expect(next.join(" ")).toContain("next local prompt");
    await send("Read\n\n" + "x".repeat(20_000), { output: {} }, "thread_parent");
    await session.prompt("check inherited history");
    expect(requests.at(-1)!.join(" ")).toContain("delta thread show thread_parent --format messages --from-item 7");
  } finally {
    await close();
  }
});

test("native compaction gets a bounded input without rewriting the session or restoring omitted tail rows", async () => {
  const { session, requests, send, close } = await setup();
  try {
    // The system prompt varies with the host, so the first request can land
    // on either side of Pi's automatic compaction threshold.
    session.settingsManager.setCompactionEnabled(false);
    for (let i = 0; i < 80; i++) {
      await send(`Remote ${i}: ${"x".repeat(4_000)}`);
    }
    await session.prompt("first prompt");
    await session.compact();
    await session.prompt("after compact");
    expect(requests).toHaveLength(3);
    for (const request of requests.slice(0, 2)) {
      expect(request.join(" ")).toContain(
        request === requests[0] ? "First: 1 " : "delta thread show thread_test --format messages --from-item 1",
      );
      const index = Number(request.join(" ").match(/Remote ([1-9]\d*):/)?.[1]);
      expect(request.join(" ")).toContain(`${index - 1} transcript items omitted`);
      expect(request.join(" ")).toContain(`Resumes: ${index}`);
      expect(request.join(" ")).toContain("Remote 0:");
      expect(request.join(" ")).not.toContain("Remote 1:");
      expect(request.join(" ").length).toBeLessThan(64_000 * 4);
    }
    expect(requests[2]!.join(" ")).toContain("faux summary");
    expect(requests[2]!.join(" ")).toContain("Remote 79:");
    expect(session.sessionManager.getBranch().filter((entry) => entry.type === "custom_message")).toHaveLength(80);
  } finally {
    await close();
  }
});

async function setup() {
  const cwd = await mkdtemp(join(tmpdir(), "pi-context-"));
  const requests: string[][] = [];
  const runtime = await ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: null });
  const core = createFauxCore({
    provider: "faux",
    api: "faux-context",
    models: [{ id: "test", contextWindow: 64_000, maxTokens: 4096 }],
  });
  runtime.registerProvider("faux", {
    api: core.api,
    baseUrl: "http://faux.invalid",
    apiKey: "faux",
    models: core.models,
    streamSimple: (model, context, options) => {
      const messages = context.messages.map((message) => JSON.stringify(message));
      requests.push(messages);
      core.setResponses([
        messages.at(-1)?.includes("use a tool")
          ? fauxAssistantMessage([fauxToolCall("missing", {})], { stopReason: "toolUse" })
          : fauxAssistantMessage(messages.join(" ").includes("<conversation>") ? "faux summary" : "ok"),
      ]);
      return core.streamSimple(model, context, options);
    },
  });
  const settingsManager = SettingsManager.inMemory();
  const connection = { threadId: threadId("thread_test"), url: "https://delta.dev/join/thread_example" };
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    extensionFactories: [
      (pi) => {
        registerRemoteContext(pi, () => connection);
        pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
          prepareDeltaContext(pi, ctx, systemPromptOptions, {
            tag: "paused",
            mode: "shared",
            producerId: producerId("pi"),
            origin: null,
            binding: { tag: "accepted", ...connection },
            cursor: { entryId: null, sequence: 1 },
            checkouts: {},
            error: null,
          });
        });
      },
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    resourceLoader,
    modelRuntime: runtime,
    model: runtime.getModel("faux", "test"),
    sessionManager: SessionManager.inMemory(),
    settingsManager,
    tools: [],
  });
  await session.bindExtensions({});
  let key = 0;
  return {
    requests,
    session,
    send: (content: string, display?: { output?: unknown; style?: string }, threadId = "thread_test") =>
      session.sendCustomMessage(
        {
          customType: REMOTE_MESSAGE_TYPE,
          display: true,
          content,
          details: { key: `message:${key++}`, threadId, display },
        },
        { triggerTurn: false },
      ),
    close: async () => {
      session.dispose();
      await rm(cwd, { recursive: true, force: true });
    },
  };
}
