import { describe, expect, it } from "vitest";
import path from "node:path";
import { formatSource } from "./format-source.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

describe("formatSource", () => {
  it("formats with the repo's .oxfmtrc.json, not oxfmt's defaults", () => {
    const source =
      "someFunction(aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb, ccccccccccccccccccccccccc);\n";
    // trailingComma "es5" leaves the last argument bare where the default ("all") adds a comma.
    expect(formatSource("scripts/example.ts", source)).toBe(
      "someFunction(\n" +
        "  aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,\n" +
        "  bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb,\n" +
        "  ccccccccccccccccccccccccc\n" +
        ");\n"
    );
  });

  it("picks the language from the path and accepts absolute paths", () => {
    expect(formatSource(path.join(REPO_ROOT, "scripts/example.json"), '{"a":[1,2]}')).toBe(
      '{ "a": [1, 2] }\n'
    );
  });

  it("throws instead of returning unformatted source", () => {
    expect(() => formatSource("scripts/example.ts", "const = ;")).toThrow(
      /oxfmt could not format scripts\/example\.ts \(exit 2\):\n[\s\S]*Unexpected token/
    );
  });
});
