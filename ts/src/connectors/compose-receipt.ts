/** A Compose write receipt sits ahead of the tool's answer. Keep the
 * indivisible list of file versions, never the answer or the arguments. */
const MISSING = '{"_compose_writes":null}';
const MAX_RECEIPT = 256 * 1024;

/** Return undefined for ordinary responses, an explicit missing receipt for
 * damaged lists. A partial list must never authorize a partial commit. */
export function composeReceipt(text: string): string | undefined {
  if (!text.startsWith('{"_compose_writes":')) return undefined;
  try {
    const answer = JSON.parse(text);
    if (answer.replayed || answer.idempotent || answer.ok === false || answer.error) return MISSING;
    return encodeReceipt(answer._compose_writes);
  } catch {
    return MISSING;
  }
}

function encodeReceipt(entries: unknown): string {
  if (!Array.isArray(entries) || !entries.every(validEntry)) return MISSING;
  const receipt = JSON.stringify({ _compose_writes: entries });
  return Buffer.byteLength(receipt) <= MAX_RECEIPT ? receipt : MISSING;
}

/** Codex can launch the Compose MCP server without the build environment.
 * Only the named metadata field may cross into the build event stream. */
export function codexComposeReceipt(result: Record<string, unknown>): string {
  const meta = result._meta;
  if (meta && typeof meta === "object" && "smartmemory.ai/compose-writes" in meta) {
    return encodeReceipt(meta["smartmemory.ai/compose-writes"]);
  }
  for (const block of Array.isArray(result.content) ? result.content : []) {
    if (typeof block?.text !== "string") continue;
    const receipt = composeReceipt(block.text);
    if (receipt) return receipt;
  }
  return MISSING;
}

/** Only project paths and version digests belong in the receipt channel. */
function validEntry(entry: unknown): boolean {
  if (!Array.isArray(entry) || entry.length !== 3) return false;
  const [file, after, before] = entry;
  const version = (value: unknown) => typeof value === "string" && /^(?:gone|[A-Za-z0-9_-]{43})$/.test(value);
  return typeof file === "string" && !!file && !file.startsWith("/") && !file.split("/").includes("..")
    && version(after) && (before === null || version(before));
}
