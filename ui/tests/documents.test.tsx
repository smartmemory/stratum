// A14-F2 (Compose): the documents a step names open in the host's reader, and a step that names none says so.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NavProvider, StepDrawer, type Nav } from "../src";

afterEach(cleanup);

const BRIEF = "docs/features/F-1/plan.md";
const RESULT = "docs/features/F-1/report.md";
const show = (text: string, nav?: Nav) => {
  const drawer = <StepDrawer step={{ id: "build", kind: "do", do: text }} state={{ status: "succeeded", attempts: [], output: { written: [RESULT] } }} events={[]} runId="r1" />;
  return render(nav ? <NavProvider nav={nav}>{drawer}</NavProvider> : drawer);
};

it("opens the documents of the brief and of the result, each once", () => {
  const opened = vi.fn();
  const document = vi.fn((path: string) => () => opened(path));
  show(`Follow ${BRIEF}.\n${BRIEF} is the plan, not https://example.com/a/b.md or ../other/secret.md`, { document });
  const names = [...screen.getByTestId("step-documents").querySelectorAll("button")].map((el) => el.textContent);
  expect(names).toEqual([BRIEF, RESULT]);
  expect(document).toHaveBeenCalledWith(BRIEF, "r1");
  fireEvent.click(screen.getByRole("button", { name: RESULT }));
  expect(opened).toHaveBeenCalledWith(RESULT);
});

it("a path stays text when the host cannot open it, and without a host", () => {
  show(BRIEF, { document: () => null });
  expect(screen.getByTestId("step-documents").textContent).toContain(BRIEF);
  expect(screen.queryByRole("button", { name: BRIEF })).toBeNull();
  cleanup();
  show(BRIEF);
  expect(screen.queryByRole("button", { name: BRIEF })).toBeNull();
});

it("says that no document is linked", () => {
  render(<StepDrawer step={{ id: "build", kind: "do", do: "Add the column" }} state={undefined} events={[]} />);
  expect(screen.getByTestId("step-documents").textContent).toContain("No document is linked to this step.");
});
