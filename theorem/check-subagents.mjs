import { spawnSync } from "node:child_process";

// Never echo child process output or parser errors. Both can contain private conversation text.
function readTree(root, run) {
  const result = run(process.env.DELTA_CLI || "delta", ["--json", "thread", "tree", root], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error("Could not read the thread. Check DELTA_CLI, sign-in and thread access.");
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error("Delta did not return valid JSON.");
  }
}

function isId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,255}$/.test(value);
}

export function checkSubagents(args, run = spawnSync) {
  const [root, expected] = args;
  if (args.length > 2 || !isId(root) || (expected !== undefined && !/^[1-9]\d{0,8}$/.test(expected))) {
    throw new Error("Usage: node theorem/check-subagents.mjs THREAD_ID [EXPECTED_COUNT]");
  }
  const tree = readTree(root, run);
  if (tree?.root_id !== root || !Array.isArray(tree.threads)) throw new Error("Unexpected Delta thread tree.");
  if (tree.next_cursor !== null) throw new Error("Incomplete or paginated tree. Check the full tree in Delta.");

  const ids = new Set([root]);
  const children = new Map();
  let count = 0;
  for (const thread of tree.threads) {
    if (!isId(thread?.id) || !isId(thread.parent_id) || typeof thread.agent_spawned !== "boolean") {
      throw new Error("Incomplete child thread metadata.");
    }
    if (ids.has(thread.id)) throw new Error("Repeated thread ID.");
    ids.add(thread.id);
    if (!children.has(thread.parent_id)) children.set(thread.parent_id, []);
    children.get(thread.parent_id).push(thread.id);
    if (thread.parent_id === root && thread.agent_spawned) {
      count++;
    }
  }
  // Each ID has a single parent. A cycle or an orphan cannot be reached from the root.
  const reachable = [root];
  for (const id of reachable) {
    for (const child of children.get(id) ?? []) reachable.push(child);
  }
  if (reachable.length !== ids.size) throw new Error("Disconnected Delta thread tree.");
  if (count === 0) throw new Error("No direct subagents found.");
  if (expected !== undefined && count !== Number(expected)) {
    throw new Error(`Expected ${expected} direct subagents, found ${count}.`);
  }
  return { directSubagents: count };
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(checkSubagents(process.argv.slice(2))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
