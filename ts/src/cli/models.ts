import { PACKAGE_VERSION as version } from "../package-version.js";
import { modelCatalog } from "../config/models.js";

export function modelsCommand(args: string[]): number {
  if (args.length !== 1 || args[0] !== "--json") {
    process.stderr.write("Usage: stratum models --json\n");
    return 2;
  }
  process.stdout.write(`${JSON.stringify({ ...modelCatalog, version })}\n`);
  return 0;
}
