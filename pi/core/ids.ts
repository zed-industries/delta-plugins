declare const brand: unique symbol;

export type Brand<T, Name extends string> = T & { readonly [brand]: Name };

export type OpId = Brand<number, "OpId">;
export type ThreadId = Brand<string, "ThreadId">;
export type ProducerId = Brand<string, "ProducerId">;

export function opId(value: number): OpId {
  return value as OpId;
}

export function threadId(value: string): ThreadId {
  return value as ThreadId;
}

export function producerId(value: string): ProducerId {
  return value as ProducerId;
}
