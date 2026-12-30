import assert from "node:assert/strict";
import test from "node:test";
import { checkSubagents } from "./check-subagents.mjs";

const root = "thread_root";
const child = { id: "thread_first", parent_id: root, name: "private title", kind: "plain", agent_spawned: true };

function fixture(threads, overrides = {}) {
  return (_cli, args, options) => {
    assert.deepEqual(args, ["--json", "thread", "tree", root]);
    assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"]);
    assert.ok(!options.shell && options.timeout > 0 && options.maxBuffer > 0);
    const tree = { root_id: root, root_name: "private title", threads, next_cursor: null, ...overrides };
    return { status: 0, stdout: JSON.stringify(tree) };
  };
}

test("counts direct subagents only and keeps titles and IDs private", () => {
  const run = fixture([
    child,
    { ...child, id: "thread_second" },
    { ...child, id: "thread_nested", parent_id: child.id },
    { ...child, id: "thread_manual", agent_spawned: false },
  ]);
  assert.deepEqual(checkSubagents([root, "2"], run), { directSubagents: 2 });
  assert.throws(() => checkSubagents([root, "3"], run), /Expected 3 direct subagents, found 2/);
});

test("requires at least one child spawned by the parent agent", () => {
  for (const threads of [[], [{ ...child, agent_spawned: false }]]) {
    assert.throws(() => checkSubagents([root], fixture(threads)), /No direct subagents/);
  }
});

test("rejects the wrong root, partial results and duplicate IDs", () => {
  for (const fields of [{ root_id: "other" }, { threads: null }, { next_cursor: "more" }]) {
    assert.throws(() => checkSubagents([root], fixture([child], fields)), /tree/);
  }
  for (const bad of [null, {}, child, { ...child, id: root }, { ...child, parent_id: null }]) {
    assert.throws(() => checkSubagents([root], fixture([child, bad])), /thread/);
  }
});

test("invalid arguments never reach Delta", () => {
  for (const args of [[], ["--help"], ["a b"], [root, "0"], [root, "1.2"], [root, "1", "extra"]]) {
    assert.throws(() => checkSubagents(args, assert.fail), /Usage/);
  }
});

test("rejects disconnected branches even when the direct count matches", () => {
  const a = { ...child, id: "a", parent_id: "b" };
  const b = { ...child, id: "b", parent_id: "a" };
  for (const extra of [[a], [a, b], [{ ...a, parent_id: "a" }]]) {
    assert.throws(() => checkSubagents([root, "1"], fixture([child, ...extra])), /Disconnected/);
  }
  assert.deepEqual(checkSubagents([root, "1"], fixture([b, { ...a, parent_id: child.id }, child])), {
    directSubagents: 1,
  });
});

test("suppresses private output on process and JSON failures", () => {
  for (const status of [null, 1, 0]) {
    const run = () => ({ status, stdout: "private conversation", stderr: "private path" });
    assert.throws(
      () => checkSubagents([root], run),
      (error) => !error.message.includes("private"),
    );
  }
});
