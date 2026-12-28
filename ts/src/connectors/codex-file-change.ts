/** Publish only path and operation metadata. The SDK can omit a rename target
 * that the app server provides. A missing target is never a delete operation. */
type Change = { path: string; kind: "add" | "update" | "delete"; move_path?: string };

export function patchInput(item: Record<string, unknown>) {
  const paths = new Set<string>();
  const changes: Change[] = [];
  if (typeof item.path === "string" && item.path) paths.add(item.path);
  for (const entry of Array.isArray(item.changes) ? item.changes : []) {
    if (!entry || typeof entry.path !== "string" || !entry.path) continue;
    const { path, kind, move_path } = entry;
    paths.add(path);
    if (kind !== "add" && kind !== "update" && kind !== "delete") continue;
    if (kind === "update" && typeof move_path === "string" && move_path) {
      paths.add(move_path);
      changes.push({ path, kind, move_path });
    } else changes.push({ path, kind });
  }
  const files = [...paths];
  return { file_path: files[0] ?? "", file_paths: files, file_changes: changes };
}
