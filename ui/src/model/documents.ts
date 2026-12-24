/** The Markdown documents a step names, as paths inside its project, each once. Pure: whether one can be opened is the host's question. */

// A path with a folder in front, not part of a longer path or an address. The same rule as Compose's text links.
const DOCUMENT = /(?<![\w/.:~-])(?:[\w.-]+\/)+[\w.-]+\.md\b/g;
const leavesProject = (path: string) => path.split("/").includes("..");

function texts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(texts) : [];
}

export function documentsOf(...values: unknown[]): string[] {
  const found = values.flatMap(texts).flatMap((text) => text.match(DOCUMENT) ?? []);
  return [...new Set(found)].filter((path) => !leavesProject(path));
}
