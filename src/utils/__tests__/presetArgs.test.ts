import { describe, expect, it } from "vitest";
import { formatPresetArgs } from "../presetArgs";

describe("formatPresetArgs", () => {
  it("leaves plain arguments bare and shows where one with a space ends", () => {
    expect(formatPresetArgs(["--model", "glm"])).toBe("--model glm");
    expect(formatPresetArgs(["--note", "two words"])).toBe('--note "two words"');
    expect(formatPresetArgs(["--note", "two", "words"])).toBe("--note two words");
    expect(formatPresetArgs(["--empty", ""])).toBe('--empty ""');
  });
});
