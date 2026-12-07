import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  configuredOrganizationId,
  parseProjectPolicy,
  parseProjectSettings,
  serializeProjectPolicy,
} from "../core/project-policy.ts";
import type { RecordingMode } from "../core/project-policy.ts";
import type { DeltaCli, Organization } from "../core/runtime/cli.ts";
import type { Publication, Result } from "../core/session.ts";

export async function choosePublication(
  args: string,
  cli: DeltaCli,
  ctx: ExtensionContext,
): Promise<Result<Publication | null, string>> {
  const input = args.trim();
  if (input) {
    const [organizationId, visibility, ...extra] = input.split(/\s+/);
    if (
      !organizationId?.startsWith("org_") ||
      (visibility !== "private" && visibility !== "organization") ||
      extra.length
    ) {
      return { ok: false, error: "use /delta-share or /delta-share <org-id> <private|organization>" };
    }
    return { ok: true, value: { organizationId, visibility } };
  }

  if (!ctx.hasUI) return { ok: false, error: "use /delta-share <org-id> <private|organization>" };

  // Repository settings only suggest an organization for manual shares.
  const repo = await readRepositorySettings(ctx.cwd).catch(() => null);
  const choice = await chooseOrganization(cli, ctx, repo === null ? null : configuredOrganizationId(repo.settings));
  if (!choice.ok) return choice;

  const organization = choice.value;
  if (organization === null) return { ok: true, value: null };

  const organizationAccess = `Members of ${organization.name}`;
  const privateAccess = "Just me";
  const answer = await ctx.ui.select("Who should be able to open this session in Delta?", [
    organizationAccess,
    privateAccess,
    "Cancel",
  ]);
  if (answer !== organizationAccess && answer !== privateAccess) return { ok: true, value: null };

  return {
    ok: true,
    value: { organizationId: organization.id, visibility: answer === organizationAccess ? "organization" : "private" },
  };
}

export async function setupRepository(
  cli: DeltaCli,
  ctx: ExtensionContext,
  isCurrent: () => boolean,
): Promise<Result<string | null, string>> {
  if (!ctx.hasUI) return { ok: false, error: "open an interactive Pi session to run /delta-setup" };

  const repo = await readRepositorySettings(ctx.cwd);
  if (repo === null) {
    return {
      ok: false,
      error:
        "/delta-setup sets defaults for a Git checkout. Start Pi inside a checkout, or use /delta-share for this session.",
    };
  }

  const choice = await chooseOrganization(cli, ctx, configuredOrganizationId(repo.settings));
  if (!isCurrent()) return { ok: true, value: null };
  if (!choice.ok) return choice;

  const organization = choice.value;
  if (organization === null) return { ok: true, value: null };

  const modes: [RecordingMode, string][] = [
    ["manual", "Do nothing unless I run /delta-share"],
    ["private", "Save them privately"],
    ["organization", `Share them with ${organization.name}`],
  ];
  const answer = await ctx.ui.select("What should Delta do with new Pi sessions in this repo?", [
    ...modes.map(([, label]) => label),
    "Cancel",
  ]);
  const mode = modes.find(([, label]) => label === answer)?.[0];
  if (mode === undefined || !isCurrent()) return { ok: true, value: null };

  const commonDir = await git(repo.root, ["rev-parse", "--git-common-dir"]);
  const latest = await readSettings(repo.path);
  if (!isCurrent()) {
    return { ok: true, value: null };
  }

  await excludeSettings(resolve(repo.root, commonDir, "info", "exclude"));
  if (!isCurrent()) {
    return { ok: true, value: null };
  }

  await savePolicy(repo.path, serializeProjectPolicy(latest, mode, organization.id));

  return { ok: true, value: `saved ${mode} recording for new sessions in ${organization.name}` };
}

export async function repositoryPublication(cwd: string): Promise<Publication | null> {
  const repo = await readRepositorySettings(cwd);
  if (repo === null) return null;

  try {
    const { mode, organizationId } = parseProjectPolicy(repo.settings);
    if (mode === "manual" || organizationId === null) return null;
    return { organizationId, visibility: mode };
  } catch (error: unknown) {
    throw new Error(`invalid ${SETTINGS_PATH}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

const execute = promisify(execFile);
const SETTINGS_PATH = ".delta/settings.json";

async function chooseOrganization(
  cli: DeltaCli,
  ctx: ExtensionContext,
  configured: string | null,
): Promise<Result<Organization | null, string>> {
  const result = await cli.listOrganizations();
  if (!result.ok) return { ok: false, error: result.error.reason };
  if (result.value.length === 0) return { ok: false, error: "no Delta organizations found; check delta auth status" };

  const organizations = result.value;
  const preferred = (organization: Organization): number =>
    organization.id === configured ? 0 : organization.current ? 1 : 2;
  organizations.sort((a, b) => preferred(a) - preferred(b));
  const labels = organizations.map(({ name, id }) =>
    organizations.filter((organization) => organization.name === name).length === 1
      ? `Use ${name}`
      : `Use ${name} (${id})`,
  );
  const answer = await ctx.ui.select("Which organization should store the session?", [...labels, "Cancel"]);
  return { ok: true, value: answer === undefined ? null : (organizations[labels.indexOf(answer)] ?? null) };
}

async function readRepositorySettings(
  cwd: string,
): Promise<{ root: string; path: string; settings: Record<string, unknown> } | null> {
  let root: string;
  try {
    root = await git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch (error: unknown) {
    if (isMissing(error)) return null;
    if (error instanceof Error && /not a git repository|must be run in a work tree/.test(error.message)) return null;
    throw error;
  }

  const path = join(root, SETTINGS_PATH);
  return { root, path, settings: await readSettings(path) };
}

async function readSettings(path: string): Promise<Record<string, unknown>> {
  try {
    return parseProjectSettings(await readOptionalFile(path));
  } catch (error: unknown) {
    throw new Error(`could not read ${SETTINGS_PATH}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execute("git", args, { cwd, env: { ...process.env, LC_ALL: "C" }, timeout: 5_000 });
  return stdout.trimEnd();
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
