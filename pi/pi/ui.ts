import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { getCapabilities, hyperlink, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { threadUrlOf } from "../core/session.ts";
import type { Failure, Notice, Publication, SessionState } from "../core/session.ts";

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
      const syncing = (): string[] => {
        const checkouts = Object.values(state.checkouts);
        const phase = (["blocked", "backoff", "opening", "mounted"] as const).find((tag) =>
          checkouts.some((checkout) => checkout.tag === tag),
        );
        const status = theme.fg("success", phase === "mounted" ? "Syncing chat and files" : "Syncing");
        const checkoutStatus = CHECKOUT_STATUS[phase ?? "idle"];
        const detail = checkoutStatus === null ? "" : `${sep}${theme.fg(checkoutStatus.color, checkoutStatus.text)}`;
        return [line(theme.fg("success", "●"), audience, `${status}${detail}`)];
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
              return syncing();

            case "recording":
              return recording.lastError === null ? syncing() : pending(transientStatus(recording.lastError));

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
  idle: null,
  opening: { color: "muted", text: "Connecting checkout" },
  mounted: null,
  backoff: { color: "warning", text: "Checkout reconnecting" },
  blocked: { color: "warning", text: "Checkout not syncing" },
} as const;

export function formatNotice(notice: Notice, retry: RetryCommand): string {
  switch (notice.tag) {
    case "thread_create_failed":
      return `Couldn't share this session. ${formatFailure(notice.error, retry)}`;

    case "record_messages_failed":
      return `Sync stopped. ${formatFailure(notice.error, retry)}`;

    case "thread_url_ready":
      return `Syncing to ${notice.url}`;

    case "checkout_failed":
      return `Checkout isn't syncing (${notice.directory}). ${formatFailure(notice.error, "/delta-attach")} Chat sync is unaffected.`;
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
    case "audience_conflict":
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
