import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function treeNavigation(pi: ExtensionAPI): void {
  // RPC has no tree picker; this calls the same navigation API as the TUI.
  pi.registerCommand("test-tree", {
    description: "Navigate to a saved entry by ID",
    handler: async (id, ctx) => {
      await ctx.navigateTree(id);
    },
  });

  pi.registerCommand("test-tree-before-metadata", {
    description: "Append metadata and navigate back before another recording hook runs",
    handler: async (_args, ctx) => {
      const leaf = ctx.sessionManager.getLeafId();
      if (leaf === null) throw new Error("expected an existing branch tip");

      pi.appendEntry("test-metadata");
      await ctx.navigateTree(leaf);
    },
  });
}
