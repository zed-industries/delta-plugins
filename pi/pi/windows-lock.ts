import { toNamespacedPath } from "node:path";
import koffi from "koffi";

// Open a synchronous Win32 handle directly rather than assuming Node and Bun
// share the same C runtime descriptor table.
export async function tryLockFile(path: string) {
  const handle = CreateFileW(toNamespacedPath(path), GENERIC_READ_WRITE, SHARE_ALL, null, OPEN_ALWAYS, 0, 0) as number;
  if (handle === -1) throw new Error(`CreateFileW: Windows error ${GetLastError()}`);

  let closed = false;
  const lock = {
    async close() {
      if (closed) return;
      closed = true;
      if (!CloseHandle(handle)) throw new Error(`CloseHandle: Windows error ${GetLastError()}`);
    },
  };
  let locked = false;
  try {
    // A zeroed OVERLAPPED starts at offset zero. Lock through the maximum file size.
    const flags = LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY;
    locked = LockFileEx(handle, flags, 0, 0xffffffff, 0xffffffff, Buffer.alloc(32)) !== 0;
    if (locked) return lock;
    const code = GetLastError();
    if (code === ERROR_LOCK_VIOLATION) return null;
    throw new Error(`LockFileEx: Windows error ${code}`);
  } finally {
    if (!locked) {
      await lock.close();
    }
  }
}

const kernel = koffi.load("kernel32.dll");
const CreateFileW = kernel.func(
  "intptr_t __stdcall CreateFileW(const char16_t *, uint32_t, uint32_t, void *, uint32_t, uint32_t, intptr_t)",
);
const LockFileEx = kernel.func("int __stdcall LockFileEx(intptr_t, uint32_t, uint32_t, uint32_t, uint32_t, void *)");
const CloseHandle = kernel.func("int __stdcall CloseHandle(intptr_t)");
const GetLastError: () => number = kernel.func("uint32_t __stdcall GetLastError()");

const GENERIC_READ_WRITE = 0xc0000000;
const SHARE_ALL = 7;
const OPEN_ALWAYS = 4;
const LOCKFILE_FAIL_IMMEDIATELY = 1;
const LOCKFILE_EXCLUSIVE_LOCK = 2;
const ERROR_LOCK_VIOLATION = 33;
