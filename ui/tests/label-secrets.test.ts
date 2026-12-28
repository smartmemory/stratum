import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs server module, no declarations (same as server.test.ts)
import { createHandler } from "../server/handler.mjs";
// @ts-expect-error plain .mjs server module, no declarations (same as server.test.ts)
import { detail, gateResolution, runLabel, summarize } from "../server/project.mjs";
import { deriveEdges } from "../src/model/graph";
import { persistedRun } from "./fixtures";

// Every value here is invented.
const PLANTED = "planted-word-0001";
const SAID = `login failed, password=${PLANTED} was refused`;
const KEY = "sk-" + "planted0".repeat(4);

describe("a planted secret in the text of a run (E-2b)", () => {
  it("is not in the title or the feature code of a row, whichever input field the title comes from", () => {
    for (const field of ["description", "goal", "task", "intent", "note", "slice", "feature", "scope", "featureCode"]) {
      const row = summarize(persistedRun({ input: { [field]: SAID } }));
      expect(JSON.stringify(row), field).not.toContain(PLANTED);
      expect(row.label, field).toBe("login failed, password=[hidden] was refused");
    }
  });

  it("does not leave the front part of a key where the title is cut", () => {
    const { text } = runLabel(persistedRun({ input: { task: `${"w".repeat(85)} ${KEY}` } }));
    expect(text).not.toContain("sk-");
    expect(text.length).toBeLessThanOrEqual(100);
  });

  it("is not in the step texts of a run's page, and the steps keep their ids and kinds", () => {
    const run = persistedRun();
    run.spec.flows.review.steps[0] = { id: "draft", do: SAID };
    const view = detail(run);
    expect(JSON.stringify(view)).not.toContain(PLANTED);
    expect(view.steps.map((step: { id: string; kind: string }) => [step.id, step.kind])).toEqual([["draft", "do"], ["critique", "do"], ["approve", "gate"]]);
  });

  it("the arrows between steps stay: a reference to another step's answer is no secret", () => {
    const run = persistedRun();
    run.spec.flows.review.steps[1] = {
      id: "critique",
      do: `token: \${draft.output.token} and password=${PLANTED}\${draft.output.more} with Bearer \${draft.output.bearer}`,
      with: { token: "${draft.output.token}", apiKey: `${PLANTED}\${draft.output.key}` },
    } as never;
    const step = detail(run).steps[1];
    expect(step.do).toBe("token: ${draft.output.token} and password=[hidden]${draft.output.more} with Bearer ${draft.output.bearer}");
    expect(step.with).toEqual({ token: "${draft.output.token}", apiKey: "[hidden]${draft.output.key}" });
    expect(deriveEdges(detail(run).steps).filter((edge) => edge.kind === "data").map((edge) => [edge.from, edge.to])).toEqual([["draft", "critique"]]);
  });

  it("is not in the answer to a gate decision after which the run failed", () => {
    const failed = gateResolution(1, JSON.stringify({ ok: false, error: { code: "RUN_FAILED", message: `The approval was taken, then the run failed: ${SAID}` } }));
    expect(failed).toEqual({ ok: false, kind: "error", code: "RUN_FAILED", message: "The approval was taken, then the run failed: login failed, password=[hidden] was refused" });
    expect(gateResolution(2, JSON.stringify({ conflict: true, detail: SAID })).message).not.toContain(PLANTED);
  });

  it("does not leave the server in the list, the run or its live stream", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stratum-ui-label-"));
    const run = persistedRun({ input: { task: SAID }, failure: { attempt: 1, reason: SAID }, status: "failed" });
    run.spec.flows.review.steps[0] = { id: "draft", do: SAID };
    // Two runs with the same title: the row then gets more words behind it.
    for (const id of ["run-aaaa1111", "run-bbbb2222"]) writeFileSync(join(dir, `${id}.json`), JSON.stringify({ ...run, id }));
    const handler = createHandler({ flowsDir: dir, stratumBin: join(dir, "missing-stratum.js") });
    const server = createServer(handler);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/runs`;
      const list = await (await fetch(base)).text();
      expect(JSON.parse(list)).toHaveLength(2);
      expect(list).not.toContain(PLANTED);
      expect(await (await fetch(`${base}/run-aaaa1111`)).text()).not.toContain(PLANTED);
      // The builder opens and saves this one: hidden there, the word would be lost from the workflow.
      expect(await (await fetch(`${base}/run-aaaa1111/spec`)).text()).toContain(PLANTED);
      const reader = (await fetch(`${base}/run-aaaa1111/live`)).body!.getReader();
      let said = "";
      while (!/data: .*\n\n/.test(said)) said += new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      expect(said).toContain("login failed");
      expect(said).not.toContain(PLANTED);
    } finally {
      handler.close();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the title is the first real text (E-4)", () => {
  // name | description | title
  const ROWS: Array<[string, string, string]> = [
    ["a comment first", "<!-- wasGeneratedBy: explore_design -->\nAdd the CSV export", "Add the CSV export"],
    ["a comment over lines", "<!-- made by\na tool -->\n\nAdd the CSV export", "Add the CSV export"],
    ["a status line first", "**Status:** PLANNED\n\nAdd the CSV export", "Add the CSV export"],
    ["a plain status line", "Status: PLANNED\nAdd the CSV export", "Add the CSV export"],
    ["a heading mark", "# Add the CSV export", "Add the CSV export"],
    ["all of them", "<!-- x -->\n# Add the CSV export\n**Status**: Draft of today", "Add the CSV export"],
    ["only a comment", "<!-- wasGeneratedBy: explore_design -->", "RD-4"],
    ["the start of a comment over lines", "<!--", "RD-4"],
    ["only a status line", "**Status:** PLANNED", "RD-4"],
    ["a sentence about a status stays", "Status: the pill shows the wrong colour", "Status: the pill shows the wrong colour"],
    ["a number sign in a text stays", "#12 is still open", "#12 is still open"],
  ];
  for (const [name, description, title] of ROWS) {
    it(name, () => expect(summarize(persistedRun({ input: { description, featureCode: "RD-4" } })).label).toBe(title));
  }
});
