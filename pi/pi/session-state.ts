import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ProducerId } from "../../core/ids.ts";
import { isRecord } from "../../core/json.ts";
import { parseSavedSessionState } from "../../core/session.ts";
import type { SavedSessionState } from "../../core/session.ts";

export function sessionStatePath(root: ProducerId): string {
  return join(getAgentDir(), "delta", "sessions", `${encodeURIComponent(root)}.json`);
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
  const saved = parseSavedSessionState(root, JSON.parse(raw) as unknown);
  if (saved === null) throw new Error("The saved Delta session state is invalid.");
  return saved;
}

export async function writeSessionState(root: ProducerId, state: SavedSessionState): Promise<void> {
  await writeStateFile(sessionStatePath(root), state);
}

export async function writeStateFile(path: string, value: unknown): Promise<void> {
  const json = `${JSON.stringify(value)}\n`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, json, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } catch (error: unknown) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}
