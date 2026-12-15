import { basename, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import {
  copyToClipboard,
  getMarkdownTheme,
  renderDiff,
  truncateToVisualLines,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, MessageRenderer, MessageRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import {
  Box,
  getCapabilities,
  hyperlink,
  Loader,
  Markdown,
  Spacer,
  styleTextWithAnsi,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { worktreeRef } from "../../core/ids.ts";
import type { WorktreeRef } from "../../core/ids.ts";
import { isRecord } from "../../core/json.ts";
import { readLandMetadata } from "../../core/land-result.ts";
import { threadUrlOf } from "../../core/thread.ts";
import type {
  Failure,
  Notice,
  Publication,
  RemoteOutputBlock,
  ThreadConnectionState,
  ThreadMountState,
  ThreadState,
} from "../../core/thread.ts";
import { readEditBlocks, unescapeXml } from "./remote.ts";
import type { RemoteDisplay } from "./remote.ts";

export type StatusBarTheme = Pick<Theme, "fg" | "bold">;
export type RetryCommand = "/delta-share" | "/delta-join" | "/delta-resume" | "/delta-setup" | "/delta-attach";
export type StatusBarOptions = { showUrl?: boolean; browsingHistory?: boolean };

export type StatusBarComponent = Component & {
  update(state: Readonly<ThreadState>, browsingHistory: boolean): void;
  dispose(): void;
};

export async function copyThreadLink(url: string, ctx: ExtensionContext): Promise<boolean> {
  try {
    await copyToClipboard(url);
    return true;
  } catch {
    notify(`Couldn't copy the link. ${url}`, "warning", ctx);
    return false;
  }
}

// Keep setup separate from the current thread's status: setup can also run
// while another thread is syncing. Never save a login URL in Pi history.
export function showSetupProgress(ctx: ExtensionContext, message: string | null, detail?: string): void {
  const key = "delta-setup";
  if (message === null) {
    ctx.ui.setWidget(key, undefined);
    return;
  }

  let mounted = false;
  ctx.ui.setWidget(
    key,
    (tui, theme) => {
      mounted = true;
      const loader = new Loader(
        tui,
        (frame) => theme.fg("accent", frame),
        (text) => `${theme.bold("Delta")}${theme.fg("dim", " · ")}${text}`,
        message,
      );
      const instructions = detail ? new Text(detail, 1, 0) : null;
      return {
        render(width: number) {
          return [...loader.render(width), ...(instructions?.render(width) ?? [])];
        },
        invalidate() {
          loader.invalidate();
          instructions?.invalidate();
        },
        dispose: () => loader.stop(),
      };
    },
    { placement: "aboveEditor" },
  );

  // RPC clients only support plain lines.
  if (!mounted) {
    ctx.ui.setWidget(key, [`◌ Delta · ${message}`, ...(detail?.split("\n") ?? [])], { placement: "aboveEditor" });
  }
}

export function createStatusBarComponent(
  initialState: Readonly<ThreadState>,
  tui: Pick<TUI, "mode" | "requestRender">,
  theme: StatusBarTheme,
  options: { copyLink: (url: string) => Promise<boolean>; browsingHistory?: boolean },
): StatusBarComponent {
  let state = initialState;
  let browsingHistory = options.browsingHistory ?? false;
  const copy = "Copy link";
  let button: { url: string; row: number; end: number } | undefined;
  let copied: { url: string; timer: ReturnType<typeof setTimeout> } | undefined;

  async function copyLink(url: string) {
    if (!(await options.copyLink(url)) || button?.url !== url) return;
    clearTimeout(copied?.timer);
    const timer = setTimeout(() => {
      copied = undefined;
      tui.requestRender();
    }, 2000);
    timer.unref();
    copied = { url, timer };
    tui.requestRender();
  }

  return {
    update(next, nextBrowsingHistory) {
      state = next;
      browsingHistory = nextBrowsingHistory;
      tui.requestRender();
    },

    handleMouse({ type, button: mouseButton, x, y }) {
      if (
        !button ||
        mouseButton !== "left" ||
        y !== button.row ||
        x < button.end - copy.length ||
        x >= button.end ||
        button.url !== threadUrlOf(state)
      )
        return;
      // Pi generates a click only if the component handled the press.
      if (type === "click") {
        void copyLink(button.url);
      } else if (type !== "press") {
        return;
      }
      return { handled: true };
    },

    render(width) {
      button = undefined;
      const lines = renderStatusBar(state, theme, { browsingHistory });
      if (!lines || width < 1) return [];

      const padding = width > 2 ? " " : "";
      const innerWidth = width - 2 * padding.length;
      const wrap = (line: string) => wrapTextWithAnsi(line, innerWidth).map((part) => padding + part);
      const [firstLine = "", ...restLines] = lines;
      const rows = wrap(firstLine);
      const url = threadUrlOf(state);
      if (url !== null) {
        // Pi enables mouse reporting by default in fullscreen only. The
        // renderer's opt-out isn't exposed on the public TUI interface.
        const showButton =
          tui.mode === "fullscreen" && Reflect.get(tui, "mouseEnabled") !== false && innerWidth >= copy.length;
        const right =
          showButton && copied?.url === url
            ? theme.fg("success", " ✓ Copied")
            : theme.fg("accent", showButton ? copy : url);
        const gap = innerWidth - visibleWidth(firstLine) - visibleWidth(right);
        if (gap >= 2) {
          rows[0] = `${padding}${firstLine}${" ".repeat(gap)}${right}${padding}`;
        } else {
          for (const part of wrapTextWithAnsi(right, innerWidth)) {
            rows.push(padding + " ".repeat(innerWidth - visibleWidth(part)) + part);
          }
        }
        if (showButton) {
          button = { url, row: rows.length - 1, end: width - padding.length };
        }
      }
      return [...rows, ...restLines.flatMap(wrap)];
    },

    dispose() {
      button = undefined;
      clearTimeout(copied?.timer);
    },
    invalidate() {},
  };
}

// TODO: Render collaborator presence, active remote turns, subagent activity, and multi-step progress (join/update) once watch and install flows exist.
export function renderStatusBar(
  state: Readonly<ThreadState>,
  theme: StatusBarTheme,
  options?: StatusBarOptions,
): string[] | undefined {
  const sep = theme.fg("dim", " · ");
  const url = options?.showUrl ? threadUrlOf(state) : null;
  const line = (mark: string, audience: string | null, status: string): string => {
    const parts = [theme.bold("Delta")];
    if (audience !== null) {
      parts.push(theme.fg("muted", audience));
    }
    parts.push(status);
    if (state.tag === "active" && state.thread.tag === "ready") {
      const { watch } = state.thread;
      if (watch.tag === "live") {
        if (watch.count > 0) {
          parts.push(theme.fg("muted", `${watch.count} in Delta`));
        }
        if (watch.turn !== null) {
          parts.push(
            theme.fg("muted", watch.turn.user !== null ? `${watch.turn.user}'s turn running` : "Turn running"),
          );
        }
      } else if (watch.tag === "unavailable") {
        parts.push(theme.fg("warning", "Activity unavailable"));
      } else if (watch.tag === "backoff" || (watch.tag === "connecting" && watch.attempt > 1)) {
        parts.push(theme.fg("muted", "Activity retrying"));
      }
    }
    if (options?.browsingHistory) {
      parts.push(theme.fg("muted", "Prompt here to fork"));
    }
    if (url !== null) {
      parts.push(theme.fg("accent", hyperlink(url, url)));
    }

    return `${mark} ${parts.join(sep)}`;
  };

  switch (state.tag) {
    case "unbound":
      return undefined;

    case "choosing_destination":
      return [line(theme.fg("warning", "◌"), null, theme.fg("warning", "Preparing to share"))];

    case "paused": {
      const audience = stateAudience(state);

      if (state.mode === "shared" && state.error !== null) {
        const retry: RetryCommand = state.origin === null ? "/delta-share" : "/delta-resume";
        return [
          line(theme.fg("error", "✕"), audience, theme.fg("error", "Couldn't share")),
          theme.fg("muted", formatFailure(state.error, retry)),
        ];
      }

      return [line(theme.fg("dim", "○"), audience, theme.fg("muted", "Paused"))];
    }

    case "active": {
      const audience = stateAudience(state);
      const pending = (text: string): string[] => [line(theme.fg("warning", "◌"), audience, theme.fg("warning", text))];
      const syncing = ({ upload, url, watch, mounts }: Extract<ThreadConnectionState, { tag: "ready" }>): string[] => {
        const mountStatus =
          mounts.tag === "checkouts" ? checkoutStatus(mounts.checkouts, watch) : threadMountStatus(mounts.state);
        let status: string;
        if (mountStatus !== null) {
          const uploadError = upload?.tag === "failed" ? `${sep}${theme.fg("warning", "Upload failed")}` : "";
          status = `${theme.fg(mountStatus.color, mountStatus.text)}${uploadError}`;
        } else if (upload?.tag === "failed") {
          status = theme.fg("warning", "Upload failed");
        } else {
          const conversationOnly =
            mounts.tag === "checkouts"
              ? Object.keys(mounts.checkouts).length === 0
              : watch.tag === "live" && watch.worktrees !== null
                ? watch.worktrees.length === 0
                : mounts.state.tag === "mounted" && mounts.state.worktrees.length === 0;
          const scope = conversationOnly ? " (conversation)" : "";
          const uploading = url === null && (upload?.tag === "queued" || upload?.tag === "uploading");
          status = uploading ? theme.fg("muted", `Uploading${scope}`) : theme.fg("success", `Syncing${scope}`);
        }
        const lines = [line(theme.fg("success", "●"), audience, status)];
        if (upload?.tag === "failed" && upload.error !== null) {
          lines.push(theme.fg("muted", upload.error.reason));
        }
        return lines;
      };

      switch (state.thread.tag) {
        case "creating":
          return pending(state.thread.lastError === null ? "Starting sync" : transientStatus(state.thread.lastError));

        case "backoff":
          return pending(transientStatus(state.thread.error));

        case "ready": {
          const { recording } = state.thread;

          switch (recording.tag) {
            case "idle":
              return syncing(state.thread);

            case "recording":
              return recording.lastError === null
                ? syncing(state.thread)
                : pending(transientStatus(recording.lastError));

            case "backoff":
              return pending(transientStatus(recording.error));

            case "blocked":
              return [
                line(theme.fg("error", "✕"), audience, theme.fg("error", "Stopped syncing")),
                theme.fg("muted", formatFailure(recording.error, "/delta-resume")),
              ];
          }
        }
      }
    }
  }
}

function checkoutStatus(
  checkouts: Extract<Extract<ThreadConnectionState, { tag: "ready" }>["mounts"], { tag: "checkouts" }>["checkouts"],
  watch: Extract<ThreadConnectionState, { tag: "ready" }>["watch"],
): { color: "muted" | "warning"; text: string } | null {
  const entries = Object.entries(checkouts).map(([directory, checkout]) => ({
    directory,
    phase: checkout.tag === "waiting" ? (watch.tag === "unavailable" ? "blocked" : "opening") : checkout.tag,
  }));
  const phase = (["detach_blocked", "blocked", "detach_backoff", "backoff", "detaching", "opening"] as const).find(
    (tag) => entries.some((entry) => entry.phase === tag),
  );
  if (phase === undefined) return null;

  const matching = entries.filter((entry) => entry.phase === phase).map((entry) => entry.directory);
  const names = matching.map((directory) => basename(directory) || directory).join(", ");
  const all = matching.length === entries.length;

  switch (phase) {
    case "detach_blocked":
      return { color: "warning", text: `Couldn't detach ${names}` };

    case "blocked":
      return {
        color: "warning",
        text:
          entries.length === 1 ? "Repository not syncing" : all ? "Repositories not syncing" : `${names} not syncing`,
      };

    case "detach_backoff":
      return { color: "warning", text: `Retrying detach of ${names}` };

    case "backoff":
      return { color: "warning", text: all ? "Retrying repository sync" : `Retrying ${names} sync` };

    case "detaching":
      return { color: "muted", text: `Detaching ${names}` };

    case "opening":
      return { color: "muted", text: all ? "Starting repository sync" : `Starting ${names} sync` };
  }
}

function threadMountStatus(state: ThreadMountState): { color: "muted" | "warning"; text: string } | null {
  switch (state.tag) {
    case "mounted":
      return null;

    case "mounting":
      return { color: "muted", text: "Starting repository sync" };

    case "backoff":
      return { color: "warning", text: "Retrying repository sync" };

    case "blocked":
      return { color: "warning", text: "Repository not syncing" };
  }
}

function stateAudience(state: Readonly<ThreadState>): string | null {
  switch (state.tag) {
    case "unbound":
    case "choosing_destination":
      return null;

    case "paused":
      return state.mode === "shared" && state.origin?.tag === "root" ? audienceLabel(state.origin.publication) : null;

    case "active":
      if (state.thread.tag !== "ready") {
        return state.thread.origin.tag === "root" ? audienceLabel(state.thread.origin.publication) : null;
      }
      if (state.thread.mounts.tag === "checkouts" && state.thread.mounts.origin.tag === "root") {
        return audienceLabel(state.thread.mounts.origin.publication);
      }
      if (state.thread.watch.tag === "live" && state.thread.watch.publication !== null) {
        return audienceLabel({ ...state.thread.watch.publication, organizationName: null });
      }
      return null;
  }
}

export function renderRemoteMessage(
  message: Parameters<MessageRenderer>[0],
  options: MessageRenderOptions,
  theme: Theme,
  checkoutDirectory?: (reference: WorktreeRef) => string | null,
): Component | undefined {
  const box = new Box(options.outputPad, 0);
  const key = isRecord(message.details) && typeof message.details.key === "string" ? message.details.key : "";
  if (typeof message.content === "string" && key.startsWith("recovery_fork:")) {
    const directory = /^<local-changes-forked directory="([^"]*)"/m.exec(message.content)?.[1];
    const checkout =
      directory &&
      unescapeXml(directory)
        .split(/[\\/]+/)
        .filter(Boolean)
        .at(-1)
        ?.replace(/\s+/g, " ")
        .trim();
    const folder = checkout ? `the local checkout “${checkout}”` : "a local checkout";
    box.addChild(
      new Text(
        `${theme.bold("Delta:")} Both ${folder} and the shared worktree changed. Delta kept the shared changes and saved the local edits separately. You can ask the agent to show you the saved edits or merge them into the worktree.`,
        0,
        0,
      ),
    );
    return box;
  }

  const display =
    readRemoteDisplay(message.details) ??
    (typeof message.content === "string" ? readRemoteDisplayFromText(message.content) : null);

  if (display === null) {
    if (typeof message.content !== "string") return undefined;
    box.addChild(new Markdown(message.content, 0, 0, getMarkdownTheme()));
    return box;
  }

  if (display.landMetadata !== undefined) {
    const [headline, ...lines] = stripVTControlCharacters(display.text).trim().split("\n");
    const metadata = display.landMetadata.map((field) => ({
      ...field,
      text: stripVTControlCharacters(field.text).replace(/\s+/g, " ").trim(),
    }));
    const outcome = headline?.trim();
    const color = outcome === "Merged" ? "success" : outcome === "Merge Failed" ? "error" : "customMessageLabel";
    const background =
      outcome === "Merged" ? "toolSuccessBg" : outcome === "Merge Failed" ? "toolErrorBg" : "customMessageBg";
    const card = new Box(1, 1, (line) => theme.bg(background, line));
    card.addChild(
      singleLine(`${theme.fg(color, theme.bold(outcome || display.action))} ${theme.fg("dim", "· Delta")}`),
    );
    const description = lines.join("\n").trimStart();
    const metadataLine = metadata.map(({ text }) => text).join(" ");
    let body = description;
    if (metadataLine && (body === metadataLine || body.startsWith(`${metadataLine}\n`))) {
      body = body.slice(metadataLine.length).trimStart();
      const links = metadata
        .map(({ text, url }) => {
          // Normalize web URLs before putting them in an OSC 8 escape.
          const link = url !== null && /^https?:\/\//i.test(url) ? URL.parse(url) : null;
          return link === null
            ? theme.fg("muted", text)
            : hyperlink(styleTextWithAnsi(text, theme.getFgAnsi("accent"), undefined, { underline: true }), link.href);
        })
        .join(theme.fg("dim", " · "));
      card.addChild({ render: (width) => wrapTextWithAnsi(links, width), invalidate() {} });
    }
    if (body) {
      card.addChild(new Markdown(body, 0, 0, getMarkdownTheme()));
    }
    box.addChild(card);
    return box;
  }

  const author = styleTextWithAnsi(display.author, personColor(display.person), undefined, { bold: true });
  if (display.output !== undefined) {
    const { blocks, failed } = display.output;
    const output = blocks
      .map((block) =>
        block.tag === "diff"
          ? renderDiff(numberUnifiedDiff(block.text))
          : block.text
              .split("\n")
              .map((line) => theme.fg("toolOutput", line))
              .join("\n"),
      )
      .join("\n\n");
    const card = new Box(1, 1, (line) => theme.bg(failed ? "toolErrorBg" : "toolSuccessBg", line));
    card.addChild(
      singleLine(`${theme.fg("toolTitle", theme.bold(display.action))} ${theme.fg("dim", `· ${display.author}`)}`),
    );
    if (output) {
      card.addChild({
        render(width) {
          if (options.expanded) return wrapTextWithAnsi(output, width);
          const { visualLines, skippedCount } = truncateToVisualLines(output, 10, width, 0, "start");
          return skippedCount > 0
            ? [
                ...visualLines,
                truncateToWidth(theme.fg("muted", `… ${options.keyHint("app.tools.expand", "to expand")}`), width),
              ]
            : visualLines;
        },
        invalidate() {},
      });
    }
    box.addChild(card);
    return box;
  }

  const body = display.indent ? new Box(2, 0) : box;
  const heading = `${author} ${theme.fg("dim", display.action)}`;
  const edits = display.externalEdits;
  if (edits || (display.style === "completion" && display.text)) {
    const card = edits ? new Box(1, options.expanded ? 1 : 0, (line) => theme.bg("toolPendingBg", line)) : box;
    if (edits) {
      box.addChild(card);
    }
    const summary = edits
      ? `${theme.fg("customMessageLabel", theme.bold("External changes"))} ${theme.fg("dim", "·")} ${display.action}`
      : display.action;
    const shortcut = options.expanded ? "" : options.keyText("app.tools.expand");
    const hint = shortcut ? theme.fg("muted", ` (${shortcut} to expand)`) : "";
    const compact = shortcut ? theme.fg("muted", ` (${shortcut})`) : "";
    card.addChild({
      render(width) {
        if (edits && options.expanded) return wrapTextWithAnsi(summary, width);
        if (!edits && visibleWidth(heading + hint) <= width) return [heading + hint];
        if (visibleWidth(summary + hint) <= width) return [summary + hint];
        if (visibleWidth(summary + compact) <= width) return [summary + compact];
        return [truncateToWidth(summary, width)];
      },
      invalidate() {},
    });
    if (edits?.warning) {
      card.addChild(new Text(theme.fg("warning", edits.warning), 0, 0));
    }
    if (!options.expanded) return box;
    if (edits) {
      renderExternalEdits(card, edits, theme);
      return box;
    }
  } else if (display.file === undefined) {
    body.addChild(singleLine(heading));
  } else {
    const { file } = display;
    const label = stripVTControlCharacters(file.path).replace(/\s+/g, " ").trim();
    const range = theme.fg("dim", stripVTControlCharacters(file.range));
    const relativePath =
      !file.path.includes("\0") &&
      !file.path.includes("\\") &&
      !/^[a-z]:/i.test(file.path) &&
      file.path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
    body.addChild(
      singleLine(() => {
        // Resolve from the live mount, not the directory that happened to be open when Pi saved the comment.
        const root =
          relativePath && file.worktree !== null && getCapabilities().hyperlinks
            ? checkoutDirectory?.(file.worktree)
            : null;
        const path =
          root && isAbsolute(root)
            ? hyperlink(
                styleTextWithAnsi(label, theme.getFgAnsi("accent"), undefined, { underline: true }),
                pathToFileURL(join(root, file.path)).href,
              )
            : theme.fg("dim", label);
        return `${heading} ${path}${range}`;
      }),
    );
  }
  if (display.quote !== null) {
    const quote = display.quote.replaceAll("\t", "  ");
    body.addChild({
      render(width) {
        if (width <= 2) return [truncateToWidth(theme.fg("dim", "│"), width)];
        const lines = wrapTextWithAnsi(quote, width - 2);
        const shown = options.expanded ? lines : lines.slice(0, 4);
        const quoted = shown.map((line) => theme.fg("dim", `│ ${line}`));
        if (shown.length < lines.length) {
          quoted.push(
            truncateToWidth(theme.fg("muted", `│ … ${options.keyHint("app.tools.expand", "to expand")}`), width),
          );
        }
        return quoted;
      },
      invalidate() {},
    });
  }
  if (display.text) {
    if (display.style === "user") {
      body.addChild(new UserMessageComponent(display.text, getMarkdownTheme(), 1));
    } else {
      const styling =
        display.style === "thinking"
          ? { color: (line: string) => theme.fg("thinkingText", line), italic: true }
          : undefined;
      body.addChild(new Markdown(display.text, 0, 0, getMarkdownTheme(), styling));
    }
  }
  if (body !== box) {
    box.addChild(body);
  }
  return box;
}

function renderExternalEdits(card: Box, edits: NonNullable<RemoteDisplay["externalEdits"]>, theme: Theme) {
  for (const [index, { tag, text }] of edits.blocks.entries()) {
    if (index === 0 || tag === "worktree" || edits.blocks[index - 1]?.tag === "diff") {
      card.addChild(new Spacer(1));
    }
    let row: string;
    switch (tag) {
      case "worktree":
        row = theme.fg("accent", theme.bold(text));
        break;

      case "created":
        row = `${theme.fg("success", "+")}  ${text}`;
        break;

      case "deleted":
        row = `${theme.fg("error", "−")}  ${text}`;
        break;

      case "edited":
        row = `${theme.fg("accent", "~")}  ${text}`;
        break;

      case "renamed":
        row = `   ${text.replace(" -> ", theme.fg("accent", " → "))}`;
        break;

      case "skipped":
        row = theme.fg("muted", `·  ${text}  (untracked directory skipped)`);
        break;

      case "not-recorded-view-only":
        row = theme.fg("warning", `!  ${text}  (not recorded)`);
        break;

      case "git":
      case "sparse":
        row = `${text}  ${theme.fg("muted", tag === "git" ? "· Git HEAD" : "· sparse checkout")}`;
        break;

      case "diff":
        card.addChild(new Text(renderDiff(numberUnifiedDiff(text)), 3, 0));
        continue;

      case "text":
        row = theme.fg("muted", text);
        break;
    }
    card.addChild(new Text(row, 0, 0));
  }
}

// Pi's diff renderer expects a marker followed by a line number and the line's text.
function numberUnifiedDiff(patch: string): string {
  let oldLine: number | null = null;
  let newLine: number | null = null;
  return patch
    .split("\n")
    .map((line) => {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        return line;
      }
      if (line.startsWith("diff --git ")) {
        oldLine = newLine = null;
      }
      if (oldLine === null || newLine === null) return line;
      if (line.startsWith("-")) return `-${oldLine++} ${line.slice(1)}`;
      if (line.startsWith("+")) return `+${newLine++} ${line.slice(1)}`;
      if (line.startsWith(" ")) {
        oldLine++;
        return ` ${newLine++} ${line.slice(1)}`;
      }
      return line;
    })
    .join("\n");
}

function readRemoteDisplay(details: unknown): RemoteDisplay | null {
  if (!isRecord(details) || !isRecord(details.display)) return null;

  const { author, person, action, quote, text, style, output, externalEdits, landMetadata, file, indent } =
    details.display;
  if (
    typeof author !== "string" ||
    typeof person !== "string" ||
    typeof action !== "string" ||
    (quote !== null && typeof quote !== "string") ||
    typeof text !== "string"
  ) {
    return null;
  }
  return {
    author,
    person,
    action,
    quote,
    text,
    style: style === "user" || style === "thinking" || style === "completion" ? style : undefined,
    output:
      isRecord(output) && typeof output.failed === "boolean"
        ? { failed: output.failed, blocks: Array.isArray(output.blocks) ? output.blocks.filter(isOutputBlock) : [] }
        : undefined,
    externalEdits:
      isRecord(externalEdits) && typeof externalEdits.warning === "string"
        ? { warning: externalEdits.warning, blocks: readEditBlocks(externalEdits.blocks) }
        : undefined,
    landMetadata: Array.isArray(landMetadata) ? readLandMetadata(landMetadata) : undefined,
    file:
      isRecord(file) && typeof file.path === "string" && typeof file.range === "string"
        ? {
            path: file.path,
            range: file.range,
            worktree: typeof file.worktree === "string" ? worktreeRef(file.worktree) : null,
          }
        : undefined,
    indent: indent === true,
  };
}

function isOutputBlock(block: unknown): block is RemoteOutputBlock {
  return isRecord(block) && (block.tag === "text" || block.tag === "diff") && typeof block.text === "string";
}

// Entries saved before the renderer only have the model-facing text.
function readRemoteDisplayFromText(content: string): RemoteDisplay | null {
  const heading = /^\[Delta\] ([^\n]+?) (wrote|commented)(?: on ([^\n]+))?:\n\n(.*)$/s.exec(content);
  if (heading === null) return null;

  const [, author, verb, path, body] = heading;
  const quoted = verb === "commented" ? /^((?:> [^\n]*\n)+)\n(.*)$/s.exec(body!) : null;
  return {
    author: author!,
    person: `name:${author!}`,
    action:
      verb === "wrote" ? "(person)" : path ? `commented on ${path}` : quoted ? "commented on a message" : "commented",
    quote: quoted
      ? quoted[1]!
          .slice(0, -1)
          .split("\n")
          .map((line) => line.slice(2))
          .join("\n")
      : null,
    text: quoted ? quoted[2]! : body!,
  };
}

function singleLine(text: string | (() => string)): Component {
  return {
    render: (width) => [truncateToWidth(typeof text === "string" ? text : text(), width)],
    invalidate() {},
  };
}

// Use the same terminal palette and author hash as main.
function personColor(key: string): string {
  const colors = [35, 36, 34, 95, 96, 94] as const;
  let hash = 0;
  for (const char of key) {
    hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  }
  return `\x1b[${colors[hash % colors.length]!}m`;
}

export function notifyNotice(notice: Notice, ctx: ExtensionContext): void {
  notify(formatNotice(notice), NOTICE_LEVEL[notice.tag], ctx);
}

const NOTICE_LEVEL = {
  destination_failed: "error",
  share_in_progress: "info",
  share_cancelled: "info",
  thread_create_failed: "error",
  record_messages_failed: "error",
  checkout_failed: "warning",
  checkout_detached: "info",
  checkout_stopped: "info",
  checkout_detach_failed: "warning",
  checkout_detach_pending: "info",
  checkout_not_found: "info",
  detach_not_ready: "info",
  thread_mount_failed: "warning",
  joined_checkouts_managed: "info",
  session_unshared: "info",
  resume_no_destination: "error",
  already_syncing: "info",
  share_destination_set: "warning",
  pause_unshared: "info",
  already_paused: "info",
  sync_paused: "info",
  sync_resuming: "info",
  attach_unshared: "info",
  attach_paused: "info",
  attach_connecting: "info",
  checkout_already_mounted: "info",
  checkout_already_opening: "info",
  link_no_destination: "info",
  link_pending: "info",
} as const;

export function formatNotice(notice: Notice): string {
  switch (notice.tag) {
    case "destination_failed":
      return notice.reason;

    case "share_in_progress":
      return "A share is already in progress.";

    case "share_cancelled":
      return "Share cancelled.";

    case "thread_create_failed":
      return `Couldn't share this session. ${formatFailure(notice.error, notice.retry === "share" ? "/delta-share" : "/delta-resume")}`;

    case "record_messages_failed":
      return `Stopped syncing. ${formatFailure(notice.error, "/delta-resume")}`;

    case "checkout_failed":
      return `Repository isn't syncing (${notice.directory}). ${formatFailure(notice.error, "/delta-attach")} Chat sync is unaffected.`;

    case "checkout_detached":
      return `Removed ${notice.directory} from this Delta thread. Local files are unchanged.`;

    case "checkout_stopped":
      return `Stopped syncing ${notice.directory}. Local files are unchanged.`;

    case "checkout_detach_failed":
      return `Couldn't remove ${notice.directory} from this thread: ${notice.error.reason} Retry with /delta-detach ${notice.directory}.`;

    case "checkout_detach_pending":
      return "This repository has a pending detach. Run /delta-detach with its path to retry if it failed.";

    case "checkout_not_found":
      return "This checkout isn't synced by this Pi session.";

    case "detach_not_ready":
      return "Start syncing this session before detaching a repository.";

    case "thread_mount_failed":
      return `Repository isn't syncing. ${formatFailure(notice.error, "/delta-resume")} Chat sync is unaffected.`;

    case "joined_checkouts_managed":
      return "This joined session's repositories are managed by Delta. Attach or detach repositories in Delta.";

    case "session_unshared":
      return "This session isn't syncing to Delta yet. Run /delta-share to start.";

    case "resume_no_destination":
    case "link_no_destination":
      return "No destination is set for this session. Run /delta-share to choose one.";

    case "already_syncing":
      return "This session is already syncing to Delta.";

    case "share_destination_set":
      return "This session's organization and visibility are already set.";

    case "pause_unshared":
      return "This session isn't syncing to Delta.";

    case "already_paused":
      return notice.retry === "resume"
        ? "Syncing is already paused. Run /delta-resume to continue."
        : "Syncing is already paused. Run /delta-share to choose a destination.";

    case "sync_paused":
      return "Syncing paused. Run /delta-resume when you want to continue.";

    case "sync_resuming":
      return "Resuming…";

    case "attach_unshared":
      return "Run /delta-share before attaching this repository.";

    case "attach_paused":
      return "Resume Delta syncing before attaching this repository.";

    case "attach_connecting":
      return "Wait for Delta sync to start before attaching this repository.";

    case "checkout_already_mounted":
      return "This repository is already syncing to Delta.";

    case "checkout_already_opening":
      return "Delta is already starting sync for this repository.";

    case "link_pending":
      return "The link isn't ready yet. It will appear once Delta finishes uploading this session.";
  }
}

export function formatFailure(error: Failure, retry: RetryCommand): string {
  switch (error.code) {
    case "cli_not_found":
      return `The Delta CLI isn't installed or isn't on your PATH. Install it from https://delta.dev, then run ${retry}.`;

    case "authentication_required":
      return `You're not signed in to Delta. Run /delta-login, then run ${retry}.`;

    case "wrong_account":
      return `You're signed in to a different Delta account than the one this session started with. Switch back in Delta, then run ${retry}.`;

    case "organization_required":
      return "No Delta organization is selected. Run /delta-share to pick one.";

    case "organization_not_member":
      return "Your Delta account doesn't have access to that organization. Check your account in Delta or run /delta-share to pick another.";

    case "organization_mismatch":
    case "visibility_mismatch":
      // TODO: Allow switching a session's organization or visibility once Delta supports it.
      return "This session is already linked to a different organization or visibility in Delta. Start a new Pi session to use a different destination.";

    case "not_visible":
      return "Delta can't access this session anymore. It may have been deleted or your access changed.";

    case "invalid_reference":
      return "That isn't a valid Delta thread link or ID.";

    case "not_shared":
      return "This session is no longer shared in Delta. Run /delta-share to share it again.";

    case "incompatible_app":
    case "invalid_invocation":
    case "invalid_record":
      return `Delta and the Pi plugin are out of sync. Update Delta, then run ${retry}.`;

    case "reload_required":
      // TODO: Offer first-class conflict resolution (Fork & Restore / Discard) like delta-claude.
      return `Delta rejected local changes for this session. Open it in Delta to resolve the conflict, then run ${retry}.`;

    case "sequence_gap":
    case "history_reset":
      return "Delta's copy of this session fell out of sync with Pi's history. Start a new Pi session to sync to Delta.";

    case "history_missing":
      return "A previously synced message is missing from Pi's history. Start a new Pi session to sync to Delta.";

    case "session_not_saved":
      return "This session doesn't save history (started with --no-session). Start Pi without --no-session to sync to Delta.";

    case "thread_mismatch":
      return "Delta returned a different session than the one Pi expected, so Pi stopped syncing to avoid mixing sessions.";

    default:
      return error.reason.trim() || "Delta reported an error.";
  }
}

export function notify(text: string, level: "info" | "warning" | "error", ctx: ExtensionContext): void {
  const message = `Delta · ${text}`;
  if (ctx.hasUI) {
    ctx.ui.notify(message, level);
  } else if (level !== "info") {
    process.stderr.write(`${message}\n`);
  }
}

function audienceLabel(publication: Publication): string {
  if (publication.visibility === "private") return "Private";
  return publication.organizationName ?? "Organization";
}

function transientStatus(error: Failure): string {
  switch (error.code) {
    case "app_unavailable":
    case "session_ended":
      return "Waiting for Delta";

    case "remote":
    case "sync":
      return "Can't reach Delta, retrying";

    default:
      return "Temporary sync issue, retrying";
  }
}
