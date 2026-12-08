import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext, MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import {
  Box,
  getCapabilities,
  hyperlink,
  Markdown,
  styleTextWithAnsi,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { isRecord } from "../core/json.ts";
import { threadUrlOf } from "../core/session.ts";
import type { Failure, Notice, Publication, SessionState, ThreadState } from "../core/session.ts";

export type StatusBarTheme = Pick<Theme, "fg" | "bold">;
export type RetryCommand = "/delta-share" | "/delta-resume" | "/delta-setup" | "/delta-attach";
export type StatusBarOptions = { showUrl?: boolean };

export type StatusBarComponent = Component & {
  update(state: Readonly<SessionState>): void;
};

export function createStatusBarComponent(
  initialState: Readonly<SessionState>,
  tui: Pick<TUI, "mode" | "requestRender">,
  theme: StatusBarTheme,
  supportsHyperlinks: boolean = getCapabilities().hyperlinks,
): StatusBarComponent {
  let state = initialState;

  return {
    update(next) {
      state = next;
      tui.requestRender();
    },

    render(width) {
      const innerWidth = Math.max(1, width - 2);
      const url = threadUrlOf(state);

      if (tui.mode !== "fullscreen" && !supportsHyperlinks) {
        const lines = renderStatusBar(state, theme, { showUrl: true });
        if (lines === undefined) return [];
        return lines.flatMap((line) => wrapTextWithAnsi(line, innerWidth).map((wrapped) => ` ${wrapped}`));
      }

      const lines = renderStatusBar(state, theme);
      if (lines === undefined) return [];

      const [firstLine = "", ...restLines] = lines;
      const wrappedRest = restLines.flatMap((line) =>
        wrapTextWithAnsi(line, innerWidth).map((wrapped) => ` ${wrapped}`),
      );

      if (url === null) {
        const wrappedFirst = wrapTextWithAnsi(firstLine, innerWidth).map((wrapped) => ` ${wrapped}`);
        return [...wrappedFirst, ...wrappedRest];
      }

      const link = hyperlink(theme.fg("muted", "Open in Delta"), url);
      const leftWidth = visibleWidth(firstLine);
      const linkWidth = visibleWidth(link);

      if (leftWidth + 2 + linkWidth <= innerWidth) {
        const gap = innerWidth - leftWidth - linkWidth;
        return [` ${firstLine}${" ".repeat(gap)}${link} `, ...wrappedRest];
      }

      const wrappedFirst = wrapTextWithAnsi(firstLine, innerWidth).map((wrapped) => ` ${wrapped}`);
      const pad = Math.max(0, innerWidth - linkWidth);
      return [...wrappedFirst, ` ${" ".repeat(pad)}${link}`, ...wrappedRest];
    },

    invalidate() {},
  };
}

// TODO: Render collaborator presence, active remote turns, subagent activity, and multi-step progress (join/update) once watch and install flows exist.
export function renderStatusBar(
  state: Readonly<SessionState>,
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
        if (watch.running) {
          parts.push(theme.fg("muted", "Turn running in Delta"));
        }
      } else if (watch.tag === "unavailable") {
        parts.push(theme.fg("warning", "Activity unavailable"));
      } else if (watch.tag === "backoff" || watch.attempt > 1) {
        parts.push(theme.fg("muted", "Activity reconnecting"));
      }
    }
    if (url !== null) {
      parts.push(theme.fg("accent", hyperlink(url, url)));
    }

    return `${mark} ${parts.join(sep)}`;
  };

  switch (state.tag) {
    case "unbound":
      return undefined;

    case "paused": {
      const audience = state.publication === null ? null : audienceLabel(state.publication);

      if (state.error !== null) {
        const retry: RetryCommand = state.publication === null ? "/delta-share" : "/delta-resume";
        return [
          line(theme.fg("error", "✕"), audience, theme.fg("error", "Couldn't share")),
          theme.fg("muted", formatFailure(state.error, retry)),
        ];
      }

      return [line(theme.fg("dim", "○"), audience, theme.fg("muted", "Paused"))];
    }

    case "active": {
      const audience = audienceLabel(state.publication);
      const pending = (text: string): string[] => [line(theme.fg("warning", "◌"), audience, theme.fg("warning", text))];
      const syncing = ({ upload, url, watch, checkouts }: Extract<ThreadState, { tag: "ready" }>): string[] => {
        const checkoutStates = Object.values(checkouts);
        let phase = (
          ["detach_blocked", "blocked", "detach_backoff", "backoff", "detaching", "opening", "waiting"] as const
        ).find((tag) => checkoutStates.some((checkout) => checkout.tag === tag));
        if (phase === "waiting") {
          phase = watch.tag === "unavailable" ? "blocked" : "opening";
        }

        const repositorySyncExpected = checkoutStates.some(
          ({ tag }) =>
            tag === "mounted" ||
            tag === "opening" ||
            tag === "backoff" ||
            (tag === "waiting" && watch.tag !== "unavailable"),
        );
        const status = theme.fg("success", repositorySyncExpected ? "Syncing" : "Syncing (conversation only)");
        const checkoutStatus = phase === undefined ? undefined : CHECKOUT_STATUS[phase];
        const detail =
          checkoutStatus === undefined ? "" : `${sep}${theme.fg(checkoutStatus.color, checkoutStatus.text)}`;
        let publicationStatus = "";
        if (upload?.tag === "failed") {
          publicationStatus = `${sep}${theme.fg("warning", "Upload failed")}`;
        } else if (url === null && (upload?.tag === "queued" || upload?.tag === "uploading")) {
          publicationStatus = `${sep}${theme.fg("muted", "Publishing")}`;
        }
        const lines = [line(theme.fg("success", "●"), audience, `${status}${detail}${publicationStatus}`)];
        if (upload?.tag === "failed" && upload.error !== null) {
          lines.push(theme.fg("muted", upload.error.reason));
        }
        return lines;
      };

      switch (state.thread.tag) {
        case "creating":
          return pending(state.thread.lastError === null ? "Connecting" : transientStatus(state.thread.lastError));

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
                line(theme.fg("error", "✕"), audience, theme.fg("error", "Sync stopped")),
                theme.fg("muted", formatFailure(recording.error, "/delta-resume")),
              ];
          }
        }
      }
    }
  }
}

const CHECKOUT_STATUS = {
  opening: { color: "muted", text: "Connecting repository" },
  backoff: { color: "warning", text: "Repository reconnecting" },
  blocked: { color: "warning", text: "Repository not syncing" },
  detaching: { color: "muted", text: "Detaching repository" },
  detach_backoff: { color: "warning", text: "Retrying repository detach" },
  detach_blocked: { color: "warning", text: "Repository detach failed" },
} as const;

export const renderRemoteMessage: MessageRenderer = (message, { outputPad }, theme) => {
  const box = new Box(outputPad, 0);
  const display =
    readRemoteDisplay(message.details) ??
    (typeof message.content === "string" ? readRemoteDisplayFromText(message.content) : null);

  if (display === null) {
    if (typeof message.content !== "string") return undefined;
    box.addChild(new Markdown(message.content, 0, 0, getMarkdownTheme()));
    return box;
  }

  const author = styleTextWithAnsi(display.author, personColor(display.person), undefined, { bold: true });
  box.addChild(singleLine(`${author} ${theme.fg("dim", display.action)}`));
  if (display.quote !== null) {
    for (const line of display.quote.split("\n")) {
      box.addChild(singleLine(theme.fg("dim", `│ ${line}`)));
    }
  }
  box.addChild(new Markdown(display.text, 0, 0, getMarkdownTheme()));
  return box;
};

type RemoteDisplay = { author: string; person: string; action: string; quote: string | null; text: string };

function readRemoteDisplay(details: unknown): RemoteDisplay | null {
  if (!isRecord(details) || !isRecord(details.display)) return null;

  const { author, person, action, quote, text } = details.display;
  if (
    typeof author !== "string" ||
    typeof person !== "string" ||
    typeof action !== "string" ||
    (quote !== null && typeof quote !== "string") ||
    typeof text !== "string"
  ) {
    return null;
  }
  return { author, person, action, quote, text };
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
    action: verb === "wrote" ? "(person)" : path ? `commented on ${path}` : quoted ? "commented on" : "commented",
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

function singleLine(text: string): Component {
  return {
    render: (width) => [truncateToWidth(text, width)],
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
  thread_create_failed: "error",
  record_messages_failed: "error",
  checkout_failed: "warning",
  checkout_detached: "info",
  checkout_stopped: "info",
  checkout_detach_failed: "warning",
  checkout_detach_pending: "info",
  checkout_not_found: "info",
  detach_not_ready: "info",
  session_unshared: "info",
  resume_no_destination: "error",
  already_syncing: "info",
  share_destination_set: "warning",
  pause_unshared: "info",
  already_paused: "info",
  sync_paused: "info",
  attach_unshared: "info",
  attach_paused: "info",
  attach_connecting: "info",
  checkout_already_mounted: "info",
  checkout_already_opening: "info",
  link_no_destination: "info",
  link_pending: "info",
  thread_url_ready: "info",
} as const;

export function formatNotice(notice: Notice): string {
  switch (notice.tag) {
    case "thread_create_failed":
      return `Couldn't share this session. ${formatFailure(notice.error, notice.retry === "share" ? "/delta-share" : "/delta-resume")}`;

    case "record_messages_failed":
      return `Sync stopped. ${formatFailure(notice.error, "/delta-resume")}`;

    case "thread_url_ready":
      return `Syncing to ${notice.url}`;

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
      return "Connect this session to Delta before detaching a repository.";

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

    case "attach_unshared":
      return "Run /delta-share before attaching this repository.";

    case "attach_paused":
      return "Resume Delta syncing before attaching this repository.";

    case "attach_connecting":
      return "Wait for Delta to connect before attaching this repository.";

    case "checkout_already_mounted":
      return "This repository is already syncing to Delta.";

    case "checkout_already_opening":
      return "Delta is already connecting this repository.";

    case "link_pending":
      return "The link isn't ready yet. It will appear once Delta finishes uploading this session.";
  }
}

export function formatFailure(error: Failure, retry: RetryCommand): string {
  switch (error.code) {
    case "cli_not_found":
      // TODO: Auto-install Delta like delta-claude instead of asking the user to install it manually.
      return `The Delta CLI isn't installed or isn't on your PATH. Install it from https://delta.dev, then run ${retry}.`;

    case "authentication_required":
      // TODO: Support in-plugin sign-in (delta auth login --no-wait / wait) like delta-claude.
      return `You're not signed in to Delta. Run delta auth login (or sign in via the Delta app), then run ${retry}.`;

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

    case "not_shared":
      return "This session is no longer shared in Delta. Run /delta-share to reconnect it.";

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
