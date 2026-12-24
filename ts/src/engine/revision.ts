import { createHash } from "node:crypto";
import { type ValidationError, validateSpec } from "../ir/validate.js";

/**
 * The version of a workflow: the SHA-256 of its validated form in canonical JSON. A run stores this number as
 * `revisionDigest`, so a list of workflows and the run started from one of them can say the same version.
 */
export function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

export type WorkflowVersion = { ok: true; version: string } | { ok: false; errors: ValidationError[] };

/** The version a run of `spec` stores when it is planned without a policy bundle, or why the engine refuses the spec. */
export function workflowVersion(spec: unknown): WorkflowVersion {
  const authored = validateSpec(spec);
  if (!authored.ok) return { ok: false, errors: authored.errors };
  // `planRun` in engine.ts validates a second time after it merged the policy; the same two steps give the same number.
  const effective = validateSpec(authored.value, { expressions: "skip" });
  return effective.ok ? { ok: true, version: digest(effective.value) } : { ok: false, errors: effective.errors };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("effective specification contains a non-JSON value");
    return serialized;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  throw new Error("effective specification contains a non-JSON value");
}
