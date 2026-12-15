import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isNonEmptyString, isRecord } from "../../core/json.ts";
import type { BranchRef } from "../../core/session.ts";

const LAUNCH = "delta-subagent-launch";

export type Child = {
  agent: string;
  file: string;
  branch: BranchRef;
  completedCall: string | null;
  inherited: boolean;
};

export function observeLaunch(
  pi: Pick<ExtensionAPI, "appendEntry">,
  call: string,
  result: unknown,
  seen: Set<string>,
): string[] {
  if (!isRecord(result) || !isRecord(result.details)) return [];
  const { progress, results, runId, context, workflowChildren } = result.details;
  function remember(file: string, agent: string, mode: unknown, run: string) {
    const key = JSON.stringify([run, file]);
    if (seen.has(key)) return;
    pi.appendEntry(LAUNCH, { call, agent, file, context: mode, runId: run });
    seen.add(key);
  }
  if (
    isRecord(workflowChildren) &&
    workflowChildren.parentToolCallId === call &&
    Array.isArray(workflowChildren.children)
  ) {
    for (const child of workflowChildren.children as unknown[]) {
      if (
        !isRecord(child) ||
        child.state !== "running" ||
        !isNonEmptyString(child.runId) ||
        !isNonEmptyString(child.agent) ||
        !isNonEmptyString(child.sessionFile) ||
        !isAbsolute(child.sessionFile)
      )
        continue;
      remember(child.sessionFile, child.agent, child.context, child.runId);
    }
  }
  if (!Array.isArray(progress) || !Array.isArray(results) || !isNonEmptyString(runId)) return [];

  const pending: string[] = [];
  const byIndex = new Map<number, Record<string, unknown> | null>();
  for (const item of results as unknown[]) {
    if (!isRecord(item) || (item.runId ?? runId) !== runId || typeof item.index !== "number") continue;
    byIndex.set(item.index, byIndex.has(item.index) ? null : item);
  }
  for (const row of progress as unknown[]) {
    if (!isRecord(row) || !isNonEmptyString(row.sessionFile) || !isAbsolute(row.sessionFile)) continue;
    const { sessionFile: file, agent, index } = row;
    if (!isNonEmptyString(agent) || typeof index !== "number") continue;
    const match = byIndex.get(index);
    const mode = match?.context ?? context;
    if (!match || match.agent !== agent || (mode !== "fresh" && mode !== "fork")) continue;
    remember(file, agent, mode, runId);

    // A missing acknowledgement alone says nothing while the child is starting.
    const plan = match.launchResolvedExtensions;
    if (
      row.status === "running" &&
      isRecord(plan) &&
      plan.disableAmbientExtensions === true &&
      Array.isArray(plan.configured) &&
      plan.configured.length === 0 &&
      Array.isArray(plan.required) &&
      plan.required.length === 0
    ) {
      pending.push(agent);
    }
  }
  return pending;
}

type Launch = { branch: BranchRef; position: number };

export class LaunchIndex {
  #calls = new Map<string, Launch>();
  #children = new Map<string, Child & { first: number; latest: number }>();
  #background = new Map<
    string,
    { call: string; directory: string; context: unknown; notice?: { file: unknown; agent: unknown } }
  >();

  observe(entry: SessionEntry, branch: BranchRef) {
    if (entry.type === "custom_message" && entry.customType === "subagent-notify" && isRecord(entry.details)) {
      const { runs } = entry.details;
      if (!Array.isArray(runs)) return;
      for (const run of runs as unknown[]) {
        if (!isRecord(run) || !isNonEmptyString(run.runId)) continue;
        const job = this.#background.get(run.runId);
        if (job && ["completed", "failed", "stopped"].includes(String(run.status))) {
          job.notice = { file: run.sessionValue, agent: run.agent };
        }
      }
    }
    if (entry.type === "custom" && entry.customType === LAUNCH && isRecord(entry.data)) {
      const { call, file, agent } = entry.data;
      if (isNonEmptyString(call)) {
        this.#add(call, file, agent, false, entry.data.context);
      }
    }
    if (entry.type !== "message") return;
    const message = entry.message;
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "toolCall" && part.name === "subagent") {
          this.#calls.set(part.id, { branch, position: this.#calls.size });
        }
      }
    }
    if (message.role !== "toolResult" || message.toolName !== "subagent") return;
    const call = message.toolCallId;
    const details: unknown = message.details;
    if (!this.#calls.has(call) || !isRecord(details)) return;
    const { runId, asyncDir, results } = details;
    if (details.toolCallId !== undefined && details.toolCallId !== call) return;
    if (asyncDir === undefined && Array.isArray(results)) {
      for (const row of results as unknown[]) {
        if (!isRecord(row) || row.detached) continue;
        this.#add(call, row.sessionFile, row.agent, true, row.context ?? details.context);
      }
    }
    if (isNonEmptyString(runId) && isNonEmptyString(asyncDir) && isAbsolute(asyncDir)) {
      this.#background.set(runId, { call, directory: asyncDir, context: details.context });
    }
  }

  #add(call: string, path: unknown, agent: unknown, complete: boolean, context: unknown) {
    const launch = this.#calls.get(call);
    if (!launch || !isNonEmptyString(agent) || !isNonEmptyString(path) || !isAbsolute(path)) return;
    const file = resolve(path);
    const previous = this.#children.get(file);
    const { position, branch } = launch;
    const completedCall = complete ? call : null;
    // Status reads can arrive out of order. The first run owns the branch;
    // only the newest run can authorize backfill.
    if (!previous) {
      this.#children.set(file, {
        file,
        agent,
        branch,
        completedCall,
        inherited: context === "fork",
        first: position,
        latest: position,
      });
    } else {
      if (position < previous.first) {
        previous.first = position;
        previous.branch = branch;
        previous.inherited = context === "fork";
      }
      if (position >= previous.latest) {
        previous.latest = position;
        previous.completedCall = completedCall;
      }
    }
  }

  get pending() {
    return this.#background.size > 0;
  }

  async discover(parent: string, parentId: string, signal: AbortSignal, target?: string): Promise<Child[]> {
    const file = target && resolve(target);
    const known = file ? this.#children.get(file) : undefined;
    if (known && file !== resolve(parent)) return [known];
    for (const [runId, job] of this.#background) {
      const { call, directory: asyncDir, notice } = job;
      signal.throwIfAborted();
      const status = await readStatus(asyncDir, signal);
      if (status === undefined) continue;
      if (status === null) {
        // Status files are temporary; Pi also saves completion notifications.
        if (notice) {
          this.#add(call, notice.file, notice.agent, true, job.context);
          this.#background.delete(runId);
        }
        continue;
      }
      if (
        status.runId !== runId ||
        (status.toolCallId !== undefined && status.toolCallId !== call) ||
        (status.sessionId !== parent && status.sessionId !== parentId) ||
        !Array.isArray(status.steps)
      )
        continue;

      // A paused workflow may still own a live child. Step status and a free
      // Delta lock are not proof that the runner released the session file.
      const proof = status.processTerminal;
      const closed =
        isRecord(proof) &&
        proof.runId === runId &&
        proof.state === "observed" &&
        canBackfillAfterExit(status.state) &&
        typeof status.endedAt === "number";
      for (const step of status.steps as unknown[]) {
        if (!isRecord(step)) continue;
        const file = step.sessionFile ?? (status.steps.length === 1 ? status.sessionFile : undefined);
        this.#add(
          call,
          file,
          step.agent,
          closed && canBackfillAfterExit(step.status),
          step.context ?? status.context ?? job.context,
        );
      }
      if (closed) {
        this.#background.delete(runId);
      }
      if (file && this.#children.has(file)) break;
    }
    const parentPath = resolve(parent);
    return [...this.#children.values()].filter((child) => child.file !== parentPath && (!file || child.file === file));
  }
}

// pi-subagents' AsyncStatus.state and steps[].status are not public exports.
// A paused run is safe to import only with the separate runner-exit proof.
function canBackfillAfterExit(status: unknown): boolean {
  return (
    status === "complete" ||
    status === "completed" ||
    status === "failed" ||
    status === "partial" ||
    status === "stopped" ||
    status === "rejected" ||
    status === "paused"
  );
}

async function readStatus(directory: string, signal: AbortSignal) {
  try {
    const path = join(directory, "status.json");
    if (!(await stat(path)).isFile()) return undefined;
    const status: unknown = JSON.parse(await readFile(path, { encoding: "utf8", signal }));
    return isRecord(status) ? status : undefined;
  } catch (error) {
    signal.throwIfAborted();
    if (isRecord(error) && error.code === "ENOENT") return null;
    return undefined;
  }
}
