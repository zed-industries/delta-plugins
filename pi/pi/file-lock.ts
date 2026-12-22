import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isRecord } from "../../core/json.ts";

export type FileLock = { close(): Promise<void> };

// Don't unlink lock files: another process may already have opened the same inode.
export async function tryLockFile(path: string): Promise<FileLock | null> {
  if (process.platform === "darwin") {
    const O_EXLOCK = 0x20; // Darwin's flock(LOCK_EX) at open time.
    try {
      return await open(path, constants.O_RDWR | constants.O_CREAT | O_EXLOCK | constants.O_NONBLOCK, 0o600);
    } catch (error) {
      if (isRecord(error) && error.code === "EAGAIN") return null;
      throw error;
    }
  }

  if (process.platform === "linux") return (await import("./linux-lock.ts")).tryLockFile(path);
  if (process.platform === "win32") return (await import("./windows-lock.ts")).tryLockFile(path);
  throw new Error(`Unsupported file locking platform: ${process.platform}`);
}
