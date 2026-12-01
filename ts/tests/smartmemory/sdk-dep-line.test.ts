import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// DEP-LINE guard: the dependency may be a file link while building, never at land.
// Run with STRAT_SDK_DEP_FOR_LAND=1 before landing; it must read ^2.0.12 from npm.
const spec: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).dependencies["@smartmemory/sdk-js"];

describe("@smartmemory/sdk-js dependency line", () => {
  it("is present", () => {
    expect(spec).toBeTruthy();
  });
  it.runIf(process.env.STRAT_SDK_DEP_FOR_LAND === "1")("for land: reads ^2.0.12, not a file link", () => {
    expect(spec).toBe("^2.0.12");
  });
});
