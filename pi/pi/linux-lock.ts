import { open } from "node:fs/promises";
import { constants } from "node:os";
import { getSystemErrorName } from "node:util";
import koffi from "koffi";

// Pi-Bolt disables bun:ffi in its default build. Linux flock(2) does not
// contend with the open-file-description locks used by fs-native-extensions.
export async function tryLockFile(path: string) {
  // Linux x64 and arm64 struct flock: l_type, then zero for SEEK_SET,
  // start, length (through EOF) and pid (required for OFD locks).
  const lock = Buffer.alloc(32);
  lock.writeInt16LE(F_WRLCK);
  const file = await open(path, "a+", 0o600);
  let locked = false;
  try {
    locked = fcntl(file.fd, F_OFD_SETLK, "void *", lock) === 0;
    if (locked) return file;
    const errno = koffi.errno();
    if (errno === constants.errno.EAGAIN || errno === constants.errno.EACCES) return null;
    throw new Error(`fcntl(F_OFD_SETLK): ${getSystemErrorName(-errno)}`);
  } finally {
    if (!locked) {
      await file.close();
    }
  }
}

const fcntl = koffi.load(null).func("int fcntl(int, int, ...)");
const F_OFD_SETLK = 37;
const F_WRLCK = 1;
