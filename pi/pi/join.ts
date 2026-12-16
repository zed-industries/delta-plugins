import { mkdir, open, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { producerId } from "../../core/ids.ts";
import type { ThreadId } from "../../core/ids.ts";
import type { DeltaCli } from "../../core/runtime/cli.ts";
import type { RemoteMessage } from "../../core/thread.ts";
import { startCliStream } from "./cli-stream.ts";
import { remoteDeliveryKey, remoteSessionMessage } from "./remote.ts";

/** Seed the new branch before switching: each live Pi send rebuilds the entire context. */
export async function writeJoinedSession(
  cli: DeltaCli,
  thread: ThreadId,
  session: SessionManager,
  signal: AbortSignal,
  progress: (message: string) => void,
) {
  const path = session.getSessionFile();
  const header = session.getHeader();
  if (!path || !header) throw new Error("Pi couldn't create a session file for the joined thread.");

  // Never switch with a partial snapshot: replaying the rest through Pi's
  // individual sends can block the terminal for minutes.
  const snapshot = new Map<string, RemoteMessage>();
  const count = () => `${snapshot.size.toLocaleString()} ${snapshot.size === 1 ? "item" : "items"}`;
  progress("Loading thread history…");
  const watch = new AbortController();
  const watching = AbortSignal.any([signal, watch.signal]);
  const idle = setTimeout(() => watch.abort(), 30_000);
  let complete = false;
  let nextUpdate = performance.now() + 250;
  try {
    const error = await cli.watchThread(thread, producerId(header.id), startCliStream, watching, (update) => {
      if (update.tag === "remote_message") {
        idle.refresh();
        snapshot.set(remoteDeliveryKey(update.message), update.message);
        const now = performance.now();
        if (now >= nextUpdate) {
          progress(`Loading thread history… ${count()}`);
          nextUpdate = now + 250;
        }
      } else if (update.tag === "live") {
        complete = true;
        watch.abort();
      }
    });
    signal.throwIfAborted();
    if (!complete) {
      const reason = watch.signal.aborted ? "No history received for 30 seconds." : error.reason;
      throw new Error(`Couldn't load thread history. ${reason} Try /delta-join again.`);
    }
  } finally {
    clearTimeout(idle);
  }

  // A file-backed manager scans for a first local prompt on every append. Build
  // the chain in memory instead and write Pi's own header and entries together.
  const manager = SessionManager.inMemory(header.cwd, undefined, [header]);
  progress(`Preparing Pi session… ${count()}`);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(path, "wx", 0o600);
  try {
    let buffer = `${JSON.stringify(header)}\n`;
    for (const message of snapshot.values()) {
      signal.throwIfAborted();
      const entry = remoteSessionMessage(message, thread, manager, true);
      manager.appendCustomMessageEntry(entry.customType, entry.content, entry.display, entry.details);
      buffer += `${JSON.stringify(manager.getLeafEntry())}\n`;
      // Yield between batches so Pi can redraw and process cancellation.
      if (buffer.length >= 512 * 1024) {
        await file.writeFile(buffer);
        buffer = "";
      }
    }
    await file.writeFile(buffer);
  } catch (error) {
    await unlink(path);
    throw error;
  } finally {
    await file.close();
  }
  return path;
}
