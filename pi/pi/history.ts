import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { entryId } from "../../core/ids.ts";
import type { EntryId } from "../../core/ids.ts";
import type { BranchRef, History } from "../../core/session.ts";

export const ROOT = { tag: "root" } as const;

type Route = { ref: BranchRef; tip: EntryId | null; entries: SessionEntry[] };
type Fork = Omit<History["forks"][number], "tip"> & { route: Route & { tip: EntryId } };

/** Indexes Pi's append-only history independently of the selected leaf. */
export class HistoryIndex {
  #root: Route;
  #forks = new Map<EntryId, Fork>();
  #owners = new Map<string, { route: Route; index: number } | null>();
  #conversationForks = new Set<EntryId>();
  #count = 0;
  #lastId: string | undefined;

  constructor(private readonly copiedThrough: EntryId | null) {
    this.#root = { ref: ROOT, tip: copiedThrough, entries: [] };
  }

  update(entries: readonly SessionEntry[]): { newForks: boolean; replaced: boolean } {
    const replaced = this.#count > entries.length || entries[this.#count - 1]?.id !== this.#lastId;
    if (replaced) {
      this.#root = { ref: ROOT, tip: this.copiedThrough, entries: [] };
      this.#forks.clear();
      this.#owners.clear();
      this.#conversationForks.clear();
      this.#count = 0;
    }
    let start = this.#count;
    if (start === 0 && this.copiedThrough !== null) {
      const boundary = entries.findIndex(({ id }) => id === this.copiedThrough);
      if (boundary === -1) return { newForks: false, replaced };

      // Only the copied path belongs to this recording. A standalone --fork can copy other paths too.
      const copied = new Map(entries.slice(0, boundary + 1).map((entry, index) => [entry.id, { entry, index }]));
      for (const id of copied.keys()) {
        this.#owners.set(id, null);
      }
      for (let id: string | null = this.copiedThrough; id !== null;) {
        const record = copied.get(id);
        if (!record || this.#owners.get(id)) break;
        this.#owners.set(id, { route: this.#root, index: record.index });
        id = record.entry.parentId;
      }
      start = boundary + 1;
    }

    const forkCount = this.#conversationForks.size;
    for (let index = start; index < entries.length; index++) {
      const entry = entries[index]!;
      const parent = entry.parentId === null ? this.#root : this.#owners.get(entry.parentId)?.route;
      if (parent === undefined) {
        this.#owners.set(entry.id, null);
        continue;
      }

      const id = entryId(entry.id);
      let route = parent;
      if (parent.tip !== entry.parentId) {
        const fork = { ref: { tag: "fork", firstEntry: id } as const, tip: id, entries: [] as SessionEntry[] };
        this.#forks.set(id, {
          firstEntry: id,
          parent: parent.ref,
          splitAfter: entry.parentId === null ? null : entryId(entry.parentId),
          route: fork,
        });
        route = fork;
      }
      route.tip = id;
      route.entries.push(entry);
      this.#owners.set(id, { route, index });

      // Summaries and labels alone don't create conversations. A descendant can make their path relevant.
      if (entry.type === "message" || entry.type === "custom_message") {
        for (let ref = route.ref; ref.tag === "fork" && !this.#conversationForks.has(ref.firstEntry);) {
          this.#conversationForks.add(ref.firstEntry);
          ref = this.#forks.get(ref.firstEntry)!.parent;
        }
      }
    }
    this.#count = entries.length;
    this.#lastId = entries.at(-1)?.id;
    return { newForks: this.#conversationForks.size !== forkCount, replaced };
  }

  get history(): History {
    const forks: History["forks"][number][] = [];
    for (const [id, { firstEntry, parent, splitAfter, route }] of this.#forks) {
      if (this.#conversationForks.has(id)) {
        forks.push({ firstEntry, parent, splitAfter, tip: route.tip });
      }
    }
    return { root: { tip: this.#root.tip }, forks };
  }

  branchAt(id: string | null): BranchRef | undefined {
    return id === null ? ROOT : this.#owners.get(id)?.route.ref;
  }

  hasEntry(id: string | null): boolean {
    return id === null || this.#owners.has(id);
  }

  tip(ref: BranchRef): EntryId | null | undefined {
    return ref.tag === "root" ? this.#root.tip : this.#forks.get(ref.firstEntry)?.route.tip;
  }

  entries(ref: BranchRef): readonly SessionEntry[] | null {
    return ref.tag === "root" ? this.#root.entries : (this.#forks.get(ref.firstEntry)?.route.entries ?? null);
  }

  covers(cursor: string, anchor: string): boolean {
    const later = this.#owners.get(cursor);
    const earlier = this.#owners.get(anchor);
    // A route is linear: the first entry with a different parent starts a separate route.
    return earlier != null && later?.route === earlier.route && later.index >= earlier.index;
  }
}
