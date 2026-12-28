import { readFileSync } from "node:fs";

// Both src/ and the installed dist/ live directly under the package root.
export const PACKAGE_VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
