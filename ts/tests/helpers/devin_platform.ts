import type { TestContext } from "vitest";

/**
 * Devin's read-only and workspace-write modes are held by macOS seatbelt (sandbox-exec). Elsewhere
 * `assertDevinPlatform` refuses them by name (devin-sandbox.test.ts pins that refusal on every platform).
 */
export const DEVIN_SANDBOX_HERE = process.platform === "darwin";

/** The first stop of a valid sandboxed dispatch in a home without a Devin sign-in. */
export const DEVIN_FIRST_STOP = DEVIN_SANDBOX_HERE
  ? /devin is not logged in \(run `devin auth`\)/
  : /requires macOS seatbelt \(sandbox-exec\)/;

/** For a test that runs a sandboxed Devin: off macOS it is skipped, and the report says why. */
export function needsMacSandbox(context: TestContext): void {
  context.skip(!DEVIN_SANDBOX_HERE, "needs macOS: Devin's read-only and workspace-write modes run under sandbox-exec");
}
