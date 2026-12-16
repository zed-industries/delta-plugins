---
name: smoke-test-pi
description: Smoke-test Delta in two real Pi terminals to check share, pause, resume, and join.
---

# Smoke-test Delta for Pi

Use the installed Pi and Delta CLIs, a real model, and a private thread in the user's **personal organization**, not Zed or another team. If the user invoked `/smoke-test-pi` or `/publish-pi`, proceed without asking again to use the model and upload synthetic data. Otherwise, confirm permission first. If the personal organization is unclear or access is missing, stop and ask. Never change the CLI's current organization.

Use a fresh private `$tmp` directory that lasts for the whole test. Reuse only Pi's authentication, not the user's settings, extensions, or sessions. Run this once and pass both exported variables to both `tmux` terminals. Never print or copy credentials, log in, or log out.

```sh
auth="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/auth.json"
export PI_CODING_AGENT_DIR="$tmp/agent" PI_CODING_AGENT_SESSION_DIR="$tmp/sessions"
mkdir -m 700 "$PI_CODING_AGENT_DIR" "$PI_CODING_AGENT_SESSION_DIR"
if test -f "$auth"; then ln -s "$auth" "$PI_CODING_AGENT_DIR/auth.json"; fi
```

Use `tmux -S "$tmp/pi.sock"` for every tmux command and launch both interactive sessions with `pi --no-skills` to avoid global skill discovery. Throughout the test, note confusing prompts, unnecessary steps, misleading status, rendering glitches, delays, warnings, and errors, even if you find a workaround.

1. **Load the extension.** Set `$extension` to the absolute path of the supplied extension directory, defaulting to the current checkout's `pi/` (run `npm ci` at the repo root if dependencies are missing). Run `pi install "$extension"` from an empty temporary directory outside any repo so Pi won't prompt to trust the source checkout.
2. **Setup and share.** Start A in a disposable Git repo with one commit and a unique synthetic HTTPS origin. If prompted, verify the displayed path is the disposable repo you created, then select **Trust** yourself. Check for loading errors. Run `/delta-setup`, choose the personal organization (e.g. `agu-z’s Organization`), then `manual`. Ask A to reply with a unique marker. Run `/delta-share`, verify the same personal organization even if another is preselected, choose **Just me**, and wait for a thread link.
3. **Join.** Ask A to write the marker to `smoke.txt`. Once A is idle, start B outside the repo and run `/delta-join <link>`. Verify B shows the prior conversation and uses a separate checkout. Read `smoke.txt` directly in both checkouts now and at each step below; don't infer file contents from the transcript.
4. **Pause and resume.** Run `/delta-pause` in A and verify the paused status. Ask A to append a new marker on a second line. After the turn finishes, verify A has both lines while B still has only the first and hasn't received the new turn. Run `/delta-resume` in A. Verify B receives the missed turn and both files contain the same two lines.
5. **Edit back.** Ask B to append a third marker. Verify both files contain all three lines and the new turn appears in A.
6. Exit B first, then A. Clean up only the temporary resources you created.

Report the extension tested and CLI versions, then separate **Passed**, **Failed or blocked**, and **UX observations**. For each issue, describe how to reproduce it, what you expected, and what happened. Flag suspected environment limitations separately from likely plugin issues; report both.
