import { existsSync } from "node:fs";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function fauxModel(pi: ExtensionAPI): void {
  const core = createFauxCore({
    api: "faux-e2e",
    provider: "faux",
    models: [{ id: "faux-1", reasoning: true, input: ["text", "image"] }],
  });

  pi.registerProvider("faux", {
    baseUrl: "http://faux.invalid",
    apiKey: "faux",
    api: "faux-e2e",
    models: [
      {
        id: "faux-1",
        name: "Faux",
        compat: process.env.PI_TEST_SYSTEM_UPDATES === "1" ? { supportsMidConvoSystemMessages: true } : undefined,
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4_096,
      },
    ],
    streamSimple: (model, context, options) => {
      core.setResponses([respond]);
      return core.streamSimple(model, context, options);
    },
  });
}

const respond: FauxResponseFactory = async (context, options) => {
  const last = context.messages.at(-1);
  if (last?.role === "toolResult") {
    if (
      last.toolName === "write" &&
      context.messages.some((m) => m.role === "user" && extractText(m.content).includes("change the checkout"))
    ) {
      return fauxAssistantMessage("Child edited the checkout.");
    }
    if (last.toolName === "subagent") {
      return fauxAssistantMessage(`Delegation: ${extractText(last.content)}`);
    }
    if (
      last.toolName === "read" &&
      context.messages.some((m) => m.role === "user" && extractText(m.content).includes("read the child fixture"))
    ) {
      while (!existsSync("release-child")) {
        await sleep(20, undefined, { signal: options?.signal });
      }
      if (context.messages.some((m) => m.role === "user" && extractText(m.content).includes("change the checkout"))) {
        return writeNote();
      }
      return fauxAssistantMessage("Child finished.");
    }
    if (last.toolName === "bash") {
      return fauxAssistantMessage(
        [
          fauxToolCall("edit", { path: "note.txt", edits: [{ oldText: "before", newText: "after" }] }),
          fauxToolCall("read", { path: "pixel.png" }),
        ],
        { stopReason: "toolUse" },
      );
    }

    return fauxAssistantMessage("Workflow complete.");
  }

  const text = extractText(last && "content" in last ? last.content : undefined).trim();
  if (text.startsWith('<skill name="delta-threads"') && text.includes("delta blame src/example.ts")) {
    return fauxAssistantMessage("Loaded the Delta skill.");
  }
  while (existsSync("hold-reply")) {
    await sleep(20, undefined, { signal: options?.signal });
  }
  if (text === "parallel workflow") {
    return fauxAssistantMessage([fauxToolCall("subagent", { workflow: "./workers.js", async: false })], {
      stopReason: "toolUse",
    });
  }
  if (text.startsWith("resume child ")) {
    return fauxAssistantMessage(
      [
        fauxToolCall("subagent", {
          action: "resume",
          id: text.slice("resume child ".length),
          message: "Read the Delta exchange.",
        }),
      ],
      { stopReason: "toolUse" },
    );
  }
  if (text.includes("Read the Delta exchange.")) {
    const history = context.messages
      .filter((m) => m.role === "user")
      .map((m) => extractText(m.content))
      .join("\n");
    const imported = history.includes("What is the next color?") && history.includes("The next color is ultramarine.");
    return fauxAssistantMessage(imported ? "The child saw Delta's exchange." : "The child did not see the exchange.");
  }
  if (text.includes("change the checkout") && !text.includes("read the child fixture")) {
    return writeNote();
  }
  if (text.startsWith("delegate ") || text.includes("launch a nested child")) {
    const nested = text.includes("launch a nested child");
    const agent = nested ? "leaf" : text === "delegate offline" ? "offline-worker" : "worker";
    const task = text.includes("checkout")
      ? text.includes("background")
        ? "read the child fixture then change the checkout"
        : "change the checkout"
      : nested
        ? "nested response"
        : text === "delegate nested"
          ? "launch a nested child"
          : "read the child fixture";
    return fauxAssistantMessage(
      [
        fauxToolCall("subagent", {
          agent,
          task,
          worktree: text.includes("isolated"),
          async: text.includes("background"),
          options: { context: text.includes("fork") ? "fork" : "fresh" },
        }),
      ],
      { stopReason: "toolUse" },
    );
  }
  if (text.includes("read the child fixture")) {
    return fauxAssistantMessage([fauxText("Child started."), fauxToolCall("read", { path: "child.txt" })], {
      stopReason: "toolUse",
    });
  }
  if (text === "hit the output token limit") {
    return fauxAssistantMessage("A partial reply.", { stopReason: "length" });
  }

  if (text === "wait for Delta to stop this turn") {
    const signal = options?.signal;
    await new Promise<void>((resolve) => {
      if (!signal || signal.aborted) {
        resolve();
      } else {
        signal.addEventListener("abort", () => resolve(), { once: true });
      }
    });
    return fauxAssistantMessage("This reply should not be recorded.");
  }

  if (text === "inspect Delta prompt" || text === "read Delta context") {
    const notices = context.messages
      .filter((message) => message.role === "user")
      .map((message) => extractText(message.content))
      .filter((message) => message.startsWith("[Delta] "));
    if (text === "read Delta context") return fauxAssistantMessage(JSON.stringify(notices));
    const prompt = getCurrentSystemPrompt(context.messages);
    return fauxAssistantMessage(
      JSON.stringify({
        sections: prompt.match(/<delta>[\s\S]*?<\/delta>/g) ?? [],
        skill: prompt.includes("<name>delta-threads</name>"),
        notices,
      }),
    );
  }

  if (text === "run tool workflow") {
    return fauxAssistantMessage(
      [
        fauxThinking("Planning file edit and check."),
        fauxText("Running tools."),
        fauxToolCall("write", { path: "note.txt", content: "before\n" }),
        fauxToolCall("bash", { command: "printf 'bash-ok'" }),
      ],
      { stopReason: "toolUse" },
    );
  }

  return fauxAssistantMessage(`Echo: ${text}`);
};

function writeNote() {
  return fauxAssistantMessage([fauxToolCall("write", { path: "note.txt", content: "child edit\n" })], {
    stopReason: "toolUse",
  });
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  return content
    .flatMap((block: unknown) => {
      if (typeof block === "object" && block !== null && "type" in block && "text" in block) {
        if (block.type === "text" && typeof block.text === "string") return [block.text];
      }
      return [];
    })
    .join("\n");
}
