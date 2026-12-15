import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ProducerId } from "../../core/ids.ts";
import { isRecord } from "../../core/json.ts";
import { parseSavedSessionState } from "../../core/session.ts";
import type { BranchRef, SavedSessionState } from "../../core/session.ts";

export function activeParent(state: SavedSessionState | undefined, ref: BranchRef) {
  if (state?.root?.tag !== "active") return null;
  const thread = ref.tag === "root" ? state.root : state.forks[ref.firstEntry];
  if (thread?.tag !== "active") return null;
  const owner =
    thread.mode === "shared" && thread.origin.tag === "fork" && !thread.origin.fork.withoutWorktrees
      ? state.root
      : thread;
  return { thread, checkouts: owner.mode === "shared" ? owner.checkouts : {} };
}

export function sessionStatePath(root: ProducerId): string {
  return join(getAgentDir(), "delta", "sessions", `${encodeURIComponent(root)}.json`);
}

// A wakeup, not a second copy of the policy. Readers always consult the
// atomic session file, including after a crash between these two writes.
export function syncSignalPath(root: ProducerId): string {
  return join(getAgentDir(), "delta", `${encodeURIComponent(root)}.sync`);
}

export async function tryLockSession(root: ProducerId): Promise<FileHandle | null> {
  const { tryLock } = await import("fs-native-extensions");
  // A producer ID can be reopened from another Pi profile. Share the lock across profiles.
  const directory = join(homedir(), CONFIG_DIR_NAME, "delta", "locks");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Don't unlink lock files: another process may already have opened the same inode.
  const file = await open(join(directory, `${encodeURIComponent(root)}.lock`), "a+", 0o600);
  try {
    if (tryLock(file.fd)) return file;
  } catch (error: unknown) {
    await file.close();
    throw error;
  }
  await file.close();
  return null;
}

export async function readSessionState(root: ProducerId): Promise<SavedSessionState | undefined> {
  let raw: string;
  try {
    raw = await readFile(sessionStatePath(root), "utf8");
  } catch (error: unknown) {
    if (isRecord(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  let saved;
  try {
    saved = parseSavedSessionState(root, JSON.parse(raw) as unknown);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    saved = null;
  }
  if (saved === null) throw new Error("Delta's saved sync state is invalid. The conversation is still in Pi.");
  return saved;
}

export async function writeSessionState(
  root: ProducerId,
  state: SavedSessionState,
  wakeChildren = true,
  lastPersistedJson?: string,
): Promise<string> {
  const json = `${JSON.stringify(state)}\n`;
  if (!wakeChildren && json === lastPersistedJson) return json;

  const path = sessionStatePath(root);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, json, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
    if (wakeChildren) {
      const signal = syncSignalPath(root);
      // Never follow a pre-existing link when publishing a wakeup.
      await writeFile(temp, "", { flag: "wx", mode: 0o600 })
        .then(() => rename(temp, signal))
        .catch(() => unlink(temp).catch(() => {}));
    }
    return json;
  } catch (error: unknown) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}
