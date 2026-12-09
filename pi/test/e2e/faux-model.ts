import { createFauxCore, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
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

  if (text === "read Delta context") {
    const remote = context.messages
      .filter((message) => message.role === "user")
      .map((message) => extractText(message.content))
      .filter((message) => message.startsWith("[Delta] "));
    return fauxAssistantMessage(JSON.stringify(remote));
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
