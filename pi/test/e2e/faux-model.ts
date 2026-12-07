import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function fauxModel(pi: ExtensionAPI): void {
  const core = createFauxCore({ api: "faux-e2e", provider: "faux", models: [{ id: "faux-1" }] });

  pi.registerProvider("faux", {
    baseUrl: "http://faux.invalid",
    apiKey: "faux",
    api: "faux-e2e",
    models: [
      {
        id: "faux-1",
        name: "Faux",
        reasoning: false,
        input: ["text"],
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

const respond: FauxResponseFactory = (context) => {
  const last = context.messages.at(-1) as { content?: unknown } | undefined;
  const text = extractText(last?.content).trim();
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
