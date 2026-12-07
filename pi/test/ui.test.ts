import { stripVTControlCharacters } from "node:util";
import { hyperlink, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";
import { producerId, Session, threadId } from "../core/index.ts";
import type { Failure, Publication } from "../core/index.ts";
import { createStatusBarComponent, formatFailure, formatNotice, renderStatusBar } from "../pi/ui.ts";
import type { RetryCommand, StatusBarTheme } from "../pi/ui.ts";

const plainTheme: StatusBarTheme = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

const privatePub: Publication = { organizationId: "org_1", organizationName: "Acme", visibility: "private" };
const orgPub: Publication = { organizationId: "org_1", organizationName: "Acme", visibility: "organization" };
const unnamedOrgPub: Publication = { organizationId: "org_1", organizationName: null, visibility: "organization" };

describe("Delta Pi status bar and failure copy", () => {
  test("pins audience after Delta and avoids flicker across backoff and retry", () => {
    const session = new Session({ now: () => 1_000 });
    expect(renderStatusBar(session.state, plainTheme)).toBeUndefined();

    const [create1] = session.step({ tag: "share", producerId: producerId("p1"), publication: orgPub }).effects;
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["◌ Delta · Acme · Connecting"]);
    if (create1?.tag !== "create_thread") throw new Error("expected create_thread");

    const [timer1] = session.step({
      tag: "create_thread_result",
      opId: create1.opId,
      result: { ok: false, error: { code: "app_unavailable", retryable: true, reason: "restarting" } },
    }).effects;
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["◌ Delta · Acme · Waiting for Delta"]);
    if (timer1?.tag !== "schedule_timer") throw new Error("expected schedule_timer");

    // Firing the backoff timer starts another create attempt without flickering back to Connecting.
    const [create2] = session.step(timer1.event).effects;
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["◌ Delta · Acme · Waiting for Delta"]);
    if (create2?.tag !== "create_thread") throw new Error("expected retry create_thread");

    const [record1] = session.step({
      tag: "create_thread_result",
      opId: create2.opId,
      result: { ok: true, value: threadId("t1") },
    }).effects;
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["● Delta · Acme · Syncing"]);
    if (record1?.tag !== "record_messages") throw new Error("expected record_messages");

    const [recordTimer] = session.step({
      tag: "record_messages_result",
      opId: record1.opId,
      cursor: { entryId: null, sequence: 1 },
      result: { ok: false, error: { code: "remote", retryable: true, reason: "offline" } },
    }).effects;
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["◌ Delta · Acme · Can't reach Delta, retrying"]);
    if (recordTimer?.tag !== "schedule_timer") throw new Error("expected schedule_timer");

    // Retrying a failed append stays on the transient label until it succeeds.
    const [record2] = session.step(recordTimer.event).effects;
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["◌ Delta · Acme · Can't reach Delta, retrying"]);
    if (record2?.tag !== "record_messages") throw new Error("expected record_messages");

    session.step({
      tag: "record_messages_result",
      opId: record2.opId,
      cursor: { entryId: null, sequence: 1 },
      result: { ok: true, value: undefined },
    });
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["● Delta · Acme · Syncing"]);

    session.step({ tag: "pause" });
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["○ Delta · Acme · Paused"]);
  });

  test("shows 2-line error status bar on permanent share or sync failure and recovers on /delta-resume", () => {
    const session = new Session({ now: () => 0 });
    const [create] = session.step({ tag: "share", producerId: producerId("p1"), publication: privatePub }).effects;
    if (create?.tag !== "create_thread") throw new Error("expected create_thread");

    const shareFailed = session.step({
      tag: "create_thread_result",
      opId: create.opId,
      result: { ok: false, error: { code: "authentication_required", retryable: false, reason: "signed out" } },
    });
    expect(renderStatusBar(session.state, plainTheme)).toEqual([
      "✕ Delta · Couldn't share",
      "You're not signed in to Delta. Run delta auth login (or sign in via the Delta app), then run /delta-share.",
    ]);
    expect(formatNotice(shareFailed.notices[0]!, "/delta-share")).toBe(
      "Couldn't share this session. You're not signed in to Delta. Run delta auth login (or sign in via the Delta app), then run /delta-share.",
    );

    const [create2] = session.step({ tag: "share", producerId: producerId("p1"), publication: unnamedOrgPub }).effects;
    if (create2?.tag !== "create_thread") throw new Error("expected create_thread");
    const [record] = session.step({
      tag: "create_thread_result",
      opId: create2.opId,
      result: { ok: true, value: threadId("t1") },
    }).effects;
    if (record?.tag !== "record_messages") throw new Error("expected record_messages");

    session.step({
      tag: "record_messages_result",
      opId: record.opId,
      cursor: { entryId: null, sequence: 1 },
      result: { ok: false, error: { code: "incompatible_app", retryable: false, reason: "old app" } },
    });
    expect(renderStatusBar(session.state, plainTheme)).toEqual([
      "✕ Delta · Organization · Sync stopped",
      "Delta and the Pi plugin are out of sync. Update Delta, then run /delta-resume.",
    ]);

    const resumed = session.step({ tag: "resume" });
    expect(resumed.effects.map(({ tag }) => tag)).toEqual(["record_messages"]);
    expect(renderStatusBar(session.state, plainTheme)).toEqual(["● Delta · Organization · Syncing"]);
  });

  test("renders right-aligned OSC 8 Open in Delta link in fullscreen and inline URL in regular non-hyperlink terminals", () => {
    const url = "https://delta.dev/join/thread_abc";
    const session = new Session({ now: () => 0 });
    const [create] = session.step({ tag: "share", producerId: producerId("p1"), publication: orgPub }).effects;
    if (create?.tag !== "create_thread") throw new Error("expected create_thread");

    const created = session.step({
      tag: "create_thread_result",
      opId: create.opId,
      result: { ok: true, value: threadId("t1") },
    });
    const fetchLink = created.effects.find((effect) => effect.tag === "fetch_thread_url");
    if (fetchLink?.tag !== "fetch_thread_url") throw new Error("expected fetch_thread_url");

    const ready = session.step({
      tag: "fetch_thread_url_result",
      opId: fetchLink.opId,
      result: { ok: true, value: url },
    });
    expect(formatNotice(ready.notices[0]!, "/delta-resume")).toBe(`Syncing to ${url}`);

    const fullscreen = createStatusBarComponent(
      session.state,
      { mode: "fullscreen", requestRender: () => {} },
      plainTheme,
      false,
    );

    const width = 60;
    const [row] = fullscreen.render(width);
    expect(row).toBeDefined();
    expect(visibleWidth(row!)).toBe(width);
    expect(row).toContain(hyperlink("Open in Delta", url));
    expect(stripVTControlCharacters(row!)).toMatch(/^ ● Delta · Acme · Syncing {2,}Open in Delta $/);

    // Narrow widths wrap cleanly without overflowing.
    for (const line of fullscreen.render(24)) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(24);
    }

    // Regular (non-fullscreen) mode with OSC 8 support also uses the right-aligned link.
    const regularHyperlink = createStatusBarComponent(
      session.state,
      { mode: "regular", requestRender: () => {} },
      plainTheme,
      true,
    );
    expect(stripVTControlCharacters(regularHyperlink.render(width)[0]!)).toMatch(
      /^ ● Delta · Acme · Syncing {2,}Open in Delta $/,
    );

    // Regular mode without OSC 8 support shows the raw URL inline.
    const regularPlain = createStatusBarComponent(
      session.state,
      { mode: "regular", requestRender: () => {} },
      plainTheme,
      false,
    );
    expect(regularPlain.render(100).map(stripVTControlCharacters)).toEqual([` ● Delta · Acme · Syncing · ${url}`]);
  });

  test("formats known failure codes without raw codes", () => {
    const codes = [
      "cli_not_found",
      "authentication_required",
      "wrong_account",
      "organization_required",
      "organization_not_member",
      "organization_mismatch",
      "audience_conflict",
      "not_visible",
      "not_shared",
      "incompatible_app",
      "invalid_invocation",
      "invalid_record",
      "reload_required",
      "sequence_gap",
      "history_reset",
      "history_missing",
      "session_not_saved",
      "thread_mismatch",
      "unknown_future_code",
      null,
    ];

    for (const code of codes) {
      const error: Failure = { code, reason: "Something went wrong" };
      for (const retry of ["/delta-share", "/delta-resume", "/delta-setup"] as RetryCommand[]) {
        const text = formatFailure(error, retry);
        expect(text.length).toBeGreaterThan(0);
        if (code !== null && code !== "unknown_future_code") {
          expect(text).not.toContain(code);
        }
      }
    }

    expect(formatFailure({ code: "unknown_future_code", reason: "Disk full" }, "/delta-resume")).toBe("Disk full");
  });
});
