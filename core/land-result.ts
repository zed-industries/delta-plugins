import { isNonEmptyString, isRecord } from "./json.ts";

export type LandMetadataField = { text: string; url: string | null };

export function readLandMetadata(value: unknown): LandMetadataField[] {
  if (!Array.isArray(value)) return [];

  return (value as unknown[]).flatMap((field) =>
    isRecord(field) && isNonEmptyString(field.text)
      ? [{ text: field.text, url: isNonEmptyString(field.url) ? field.url : null }]
      : [],
  );
}
