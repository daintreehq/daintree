import { describe, it, expect } from "vitest";
import { evaluate, fingerprint } from "./check-plugin-cli-release.mjs";

const recorded = { version: "0.2.0", schemaSha256: "aaa" };

describe("check-plugin-cli-release", () => {
  it("passes when version and schema both match the record", () => {
    expect(evaluate({ recorded, version: "0.2.0", schemaHash: "aaa" })).toEqual(
      { ok: true },
    );
  });

  it("fails a schema change shipped without a version bump", () => {
    const result = evaluate({ recorded, version: "0.2.0", schemaHash: "bbb" });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/Bump the version/);
  });

  it("fails a version bump that was not recorded", () => {
    const result = evaluate({ recorded, version: "0.3.0", schemaHash: "aaa" });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/--update/);
  });

  it("fails when the record is missing", () => {
    expect(
      evaluate({ recorded: null, version: "0.2.0", schemaHash: "aaa" }).ok,
    ).toBe(false);
  });

  it("fingerprints the files in order and keeps them separate", () => {
    expect(fingerprint(["a", "b"])).not.toBe(fingerprint(["ab", ""]));
    expect(fingerprint(["a", "b"])).not.toBe(fingerprint(["b", "a"]));
  });
});
