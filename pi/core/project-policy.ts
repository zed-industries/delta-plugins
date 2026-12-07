import { isRecord } from "./json.ts";
import type { Visibility } from "./session.ts";

export type RecordingMode = "manual" | Visibility;

export type ProjectPolicy = {
  mode: RecordingMode;
  organizationId: string | null;
};

export function parseProjectSettings(text: string | undefined): Record<string, unknown> {
  const document: unknown = text === undefined ? {} : JSON.parse(text);
  if (!isRecord(document)) throw new Error("expected a JSON object");
  return document;
}

export function parseProjectPolicy(document: Record<string, unknown>): ProjectPolicy {
  const { threads } = document;
  if (threads === undefined) return { mode: "manual", organizationId: null };
  if (!isRecord(threads)) throw new Error("threads must be an object");

  const mode = threads.mode === undefined ? "manual" : threads.mode;
  if (mode !== "manual" && mode !== "private" && mode !== "organization") {
    throw new Error("threads.mode must be manual, private, or organization");
  }

  const organizationId = configuredOrganizationId(document);
  if (mode !== "manual" && organizationId === null) {
    throw new Error("automatic recording requires threads.organization");
  }

  return { mode, organizationId };
}

export function configuredOrganizationId(document: Record<string, unknown>): string | null {
  const { threads } = document;
  if (!isRecord(threads) || typeof threads.organization !== "string") return null;
  return threads.organization.trim() || null;
}

export function serializeProjectPolicy(
  document: Record<string, unknown>,
  mode: RecordingMode,
  organizationId: string,
): string {
  const previous = document.threads;
  const threads = { ...(isRecord(previous) ? previous : {}), mode, organization: organizationId };
  return `${JSON.stringify({ ...document, threads }, null, 2)}\n`;
}
