declare const brand: unique symbol;

export type Brand<T, Name extends string> = T & { readonly [brand]: Name };

export type OpId = Brand<number, "OpId">;
export type EntryId = Brand<string, "EntryId">;
export type ThreadId = Brand<string, "ThreadId">;
export type ProducerId = Brand<string, "ProducerId">;
export type WorktreeRef = Brand<string, "WorktreeRef">;
export type LeaseId = Brand<string, "LeaseId">;

export function leaseId(value: string): LeaseId {
  return value as LeaseId;
}

export function opId(value: number): OpId {
  return value as OpId;
}

export function entryId(value: string): EntryId {
  return value as EntryId;
}

export function threadId(value: string): ThreadId {
  return value as ThreadId;
}

export function producerId(value: string): ProducerId {
  return value as ProducerId;
}

export function worktreeRef(value: string): WorktreeRef {
  return value as WorktreeRef;
}

export function matchesWorktreeRef(reference: WorktreeRef, exact: WorktreeRef): boolean {
  // Create returns a bare history reference; other receipts include the timeline.
  return reference === exact || (!reference.includes("#") && exact.startsWith(`${reference}#t=`));
}
