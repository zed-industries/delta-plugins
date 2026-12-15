import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  configuredOrganizationId,
  parseProjectPolicy,
  parseProjectSettings,
  serializeProjectPolicy,
} from "../../core/project-policy.ts";
import type { RecordingMode } from "../../core/project-policy.ts";
import type { DeltaCli, Organization } from "../../core/runtime/cli.ts";
import type { Effect, Publication, Result, ShareRequest, ThreadEvent } from "../../core/thread.ts";
import { formatFailure, notify } from "./ui.ts";
import type { RetryCommand } from "./ui.ts";

export async function chooseDestination(
  { publication, findCheckout, emails }: Extract<Effect, { tag: "choose_destination" }>,
  cli: DeltaCli,
  ctx: ExtensionContext,
  signal: AbortSignal,
): Promise<Extract<ThreadEvent, { tag: "choose_destination_result" }>["result"]> {
  const choice = publication
    ? { ok: true as const, value: { publication, emails } }
    : await choosePublication(cli, ctx, signal, emails);
  if (!choice.ok) return choice;
  if (choice.value === null) return { ok: true, value: null };

  signal.throwIfAborted();
  let directory: string | null = null;
  if (findCheckout) {
    try {
      directory = await repositoryRoot(ctx.cwd, signal);
    } catch (error: unknown) {
      signal.throwIfAborted();
      const detail = error instanceof Error ? error.message : String(error);
      notify(`Couldn't find the Git repository: ${detail}. The conversation will still sync.`, "warning", ctx);
    }
  }

  return {
    ok: true,
    value: { ...choice.value, checkoutDirectories: directory === null ? [] : [directory] },
  };
}

export function parseShareArgs(args: string): Result<ShareRequest, string> {
  const tokens = args.match(/\S+/g) ?? [];
  const positional = tokens.filter((token) => token !== "--yes" && token !== "-y");
  const flags = tokens.length - positional.length;
  const confirmed = flags === 1;
  const [organizationId, visibility] = positional;
  let publication: Publication | null = null;
  if (
    organizationId &&
    /^org_[\w-]+$/.test(organizationId) &&
    (visibility === "private" || visibility === "organization")
  ) {
    publication = { organizationId, organizationName: null, visibility };
    positional.splice(0, 2);
  }
  const emails = positional.length ? parseEmails(positional.join(" ")) : [];
  if (flags > 1 || !emails || (publication?.visibility === "organization" && emails.length)) {
    return {
      ok: false,
      error: "Usage: /delta-share [<email>… | <org-id> private [<email>…] | <org-id> organization] [--yes|-y]",
    };
  }
  return { ok: true, value: { publication, confirmed, emails } };
}

function parseEmails(text: string): string[] | null {
  const addresses = text.split(/[\s,;]+/).filter(Boolean);
  if (!addresses.length || addresses.some((email) => !/^[a-z0-9_+.'%-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email)))
    return null;
  return [...new Set(addresses.map((email) => email.toLowerCase()))];
}

async function choosePublication(
  cli: DeltaCli,
  ctx: ExtensionContext,
  signal: AbortSignal,
  emails: readonly string[],
): Promise<Result<{ publication: Publication; emails: readonly string[] } | null, string>> {
  if (!ctx.hasUI) {
    return {
      ok: false,
      error:
        "Run /delta-share <org-id> private [<email>…] or /delta-share <org-id> organization when Pi has no interactive UI.",
    };
  }

  // TODO: Check for an existing thread upload intent before opening the /delta-share picker.
  // Repository settings only suggest an organization for manual shares.
  const repo = await readRepositorySettings(ctx.cwd, signal).catch(() => null);
  signal.throwIfAborted();
  const choice = await chooseOrganization(
    cli,
    ctx,
    repo === null ? null : configuredOrganizationId(repo.settings),
    "Which Delta organization should store this session?",
    "/delta-share",
    signal,
  );
  if (!choice.ok) return choice;

  const organization = choice.value;
  if (organization === null) return { ok: true, value: null };

  signal.throwIfAborted();
  const organizationAccess = `Members of ${organization.name}`;
  const privateAccess = "Just me";
  const invite = "Invite by email";
  const publication: Publication = {
    organizationId: organization.id,
    organizationName: organization.name,
    visibility: "private",
  };
  if (emails.length) return { ok: true, value: { publication, emails } };

  const answer = await ctx.ui.select(
    "Who can open this session and its synced repository in Delta?",
    [organizationAccess, privateAccess, invite, "Cancel"],
    { signal },
  );
  if (answer === invite) {
    signal.throwIfAborted();
    const text = await ctx.ui.input("Email addresses to invite", "ada@example.com, bo@example.com", { signal });
    if (!text?.trim()) return { ok: true, value: null };
    const addresses = parseEmails(text);
    if (!addresses) return { ok: false, error: "Enter valid email addresses. Nothing was shared." };
    return { ok: true, value: { publication, emails: addresses } };
  }
  if (answer !== organizationAccess && answer !== privateAccess) return { ok: true, value: null };
  if (answer === organizationAccess) {
    publication.visibility = "organization";
  }
  return { ok: true, value: { publication, emails } };
}

export async function setupRepository(
  cli: DeltaCli,
  ctx: ExtensionContext,
  isCurrent: () => boolean,
  prepare: () => Promise<boolean>,
): Promise<Result<string | null, string>> {
  if (!ctx.hasUI) return { ok: false, error: "Open an interactive Pi session to run /delta-setup." };

  const repo = await readRepositorySettings(ctx.cwd);
  if (repo === null) {
    return {
      ok: false,
      error:
        "/delta-setup sets defaults for a Git repository. Start Pi inside a repo, or run /delta-share for this session.",
    };
  }

  if (!isCurrent() || !(await prepare())) return { ok: true, value: null };
  const choice = await chooseOrganization(
    cli,
    ctx,
    configuredOrganizationId(repo.settings),
    "Which Delta organization should this repo use?",
    "/delta-setup",
  );
  if (!isCurrent()) return { ok: true, value: null };
  if (!choice.ok) return choice;

  const organization = choice.value;
  if (organization === null) return { ok: true, value: null };

  // TODO: Hide team-sharing options for personal organizations.
  const modes: { mode: RecordingMode; label: string; saved: string }[] = [
    {
      mode: "manual",
      label: "Do nothing unless I run /delta-share",
      saved: "New Pi sessions in this repo won't sync automatically. Run /delta-share whenever you want to share one.",
    },
    {
      mode: "private",
      label: "Save them privately",
      saved: `New Pi sessions in this repo will sync chat and files privately to Delta (${organization.name}).`,
    },
    {
      mode: "organization",
      label: `Share them with ${organization.name}`,
      saved: `New Pi sessions in this repo will sync chat and files with ${organization.name} in Delta.`,
    },
  ];
  const answer = await ctx.ui.select("What should Delta do with new Pi sessions in this repo?", [
    ...modes.map(({ label }) => label),
    "Cancel",
  ]);
  const selected = modes.find(({ label }) => label === answer);
  if (selected === undefined || !isCurrent()) return { ok: true, value: null };

  const commonDir = await git(repo.root, ["rev-parse", "--git-common-dir"]);
  const latest = await readSettings(repo.path);
  if (!isCurrent()) {
    return { ok: true, value: null };
  }

  await excludeSettings(resolve(repo.root, commonDir, "info", "exclude"));
  if (!isCurrent()) {
    return { ok: true, value: null };
  }

  await savePolicy(repo.path, serializeProjectPolicy(latest, selected.mode, organization.id));

  return { ok: true, value: selected.saved };
}

// TODO: Resolve and cache organizationName when auto-sharing from .delta/settings.json (or restoring a binding that only has an ID).
export async function repositoryPublication(
  cwd: string,
): Promise<Result<{ publication: Publication; directory: string } | null, string>> {
  let repo: { root: string; path: string; settings: Record<string, unknown> } | null;
  try {
    repo = await readRepositorySettings(cwd);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: `Automatic syncing skipped because ${SETTINGS_PATH} couldn't be read (${detail}). Fix the file, or run /delta-share for this session.`,
    };
  }

  if (repo === null) return { ok: true, value: null };

  try {
    const { mode, organizationId } = parseProjectPolicy(repo.settings);
    if (mode === "manual" || organizationId === null) return { ok: true, value: null };
    return {
      ok: true,
      value: { directory: repo.root, publication: { organizationId, organizationName: null, visibility: mode } },
    };
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: `Automatic syncing skipped because ${SETTINGS_PATH} has an invalid threads setting (${detail}). Run /delta-setup to fix it, or /delta-share for this session.`,
    };
  }
}

const execute = promisify(execFile);
const SETTINGS_PATH = ".delta/settings.json";

async function chooseOrganization(
  cli: DeltaCli,
  ctx: ExtensionContext,
  configured: string | null,
  prompt: string,
  retry: RetryCommand,
  signal?: AbortSignal,
): Promise<Result<Organization | null, string>> {
  const result = await cli.listOrganizations(signal);
  signal?.throwIfAborted();
  if (!result.ok) return { ok: false, error: formatFailure(result.error, retry) };
  if (result.value.length === 0) {
    return {
      ok: false,
      error: "No Delta organizations found for your account. Sign in to Delta (or join an organization) and try again.",
    };
  }

  const organizations = result.value;
  const preferred = (organization: Organization): number =>
    organization.id === configured ? 0 : organization.current ? 1 : 2;
  organizations.sort((a, b) => preferred(a) - preferred(b));
  const labels = organizations.map(({ name, id }) =>
    organizations.filter((organization) => organization.name === name).length === 1
      ? `Use ${name}`
      : `Use ${name} (${id})`,
  );
  const answer = await ctx.ui.select(prompt, [...labels, "Cancel"], { signal });
  return { ok: true, value: answer === undefined ? null : (organizations[labels.indexOf(answer)] ?? null) };
}

export async function readRepositorySettings(
  cwd: string,
  signal?: AbortSignal,
): Promise<{ root: string; path: string; settings: Record<string, unknown> } | null> {
  const root = await repositoryRoot(cwd, signal);
  if (root === null) return null;

  return settingsAtRoot(root);
}

export async function settingsAtRoot(root: string) {
  const path = join(root, SETTINGS_PATH);
  return { root, path, settings: await readSettings(path) };
}

export async function gitCheckout(cwd: string, signal: AbortSignal) {
  let output: string;
  try {
    output = await git(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], signal);
  } catch (error) {
    if (outsideRepository(error)) return null;
    throw error;
  }
  const [top, common, extra] = output.split(/\r?\n/);
  if (!top || !common || extra !== undefined) throw new Error("Git didn't identify the repository Pi is using.");
  return { root: await realpath(top), common: await realpath(common) };
}

function outsideRepository(error: unknown) {
  return error instanceof Error && /not a git repository|must be run in a work tree/.test(error.message);
}

export async function repositoryRoot(cwd: string, signal?: AbortSignal): Promise<string | null> {
  try {
    return await realpath(await git(cwd, ["rev-parse", "--show-toplevel"], signal));
  } catch (error: unknown) {
    if (isMissing(error) || outsideRepository(error)) return null;
    throw error;
  }
}

async function readSettings(path: string): Promise<Record<string, unknown>> {
  try {
    return parseProjectSettings(await readOptionalFile(path));
  } catch (error: unknown) {
    throw new Error(`Couldn't read ${path}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await execute("git", args, { cwd, env: { ...process.env, LC_ALL: "C" }, timeout: 5_000, signal });
  return stdout.replace(/\r?\n$/, "");
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error: unknown) {
    if (!isMissing(error)) throw error;
    return undefined;
  }
}

async function excludeSettings(path: string): Promise<void> {
  const previous = (await readOptionalFile(path)) ?? "";
  const pattern = `/${SETTINGS_PATH}`;
  if (previous.split(/\r?\n/).includes(pattern)) return;
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${previous.length > 0 && !previous.endsWith("\n") ? "\n" : ""}${pattern}\n`);
}

async function savePolicy(path: string, json: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, json, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } catch (error: unknown) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
