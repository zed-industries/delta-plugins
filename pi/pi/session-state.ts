import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ProducerId } from "../core/ids.ts";
import { isRecord } from "../core/json.ts";
import { parseSavedSessionState } from "../core/session.ts";
import type { SavedSessionState } from "../core/session.ts";

export function sessionStatePath(root: ProducerId): string {
  return join(getAgentDir(), "delta", "sessions", `${encodeURIComponent(root)}.json`);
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
  const json = `${JSON.stringify(state)}\n`;
  const path = sessionStatePath(root);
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
