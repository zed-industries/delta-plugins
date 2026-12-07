import fc from "fast-check";
import { expect, test } from "vitest";
import { parseProjectPolicy, parseProjectSettings, serializeProjectPolicy } from "../core/project-policy.ts";
import type { RecordingMode } from "../core/project-policy.ts";

test("repairs invalid recording settings without replacing unrelated settings", () => {
  fc.assert(
    fc.property(
      fc.constantFrom<RecordingMode>("manual", "private", "organization"),
      fc.jsonValue(),
      fc.jsonValue(),
      (mode, otherSetting, otherThreadSetting) => {
        const existing = parseProjectSettings(
          JSON.stringify({ otherSetting, threads: { otherThreadSetting, mode: "unsupported" } }),
        );
        expect(() => parseProjectPolicy(existing)).toThrow(/threads.mode/);

        const next = parseProjectSettings(serializeProjectPolicy(existing, mode, "org-example"));
        // Compare JSON values, not in-memory values such as negative zero.
        const expectedDocument: unknown = JSON.parse(
          JSON.stringify({ otherSetting, threads: { otherThreadSetting, mode, organization: "org-example" } }),
        );
        expect(next).toEqual(expectedDocument);
        expect(parseProjectPolicy(next)).toEqual({ mode, organizationId: "org-example" });
      },
    ),
  );
});
