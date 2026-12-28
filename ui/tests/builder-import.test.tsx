/** Import reads what the host can read, and says in words what it takes. */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error untyped Base44 JSX (its model, lib/spec.ts, is typed)
import { FlowBuilder } from "../src/builder";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const SPEC = { version: 1, contracts: {}, flows: { entry: "main", main: { steps: [{ id: "write", do: "write it" }] } } };
function paste(text: string, props: Record<string, unknown> = {}) {
  const ref = createRef<{ getDocument: () => unknown }>();
  render(<FlowBuilder ref={ref} {...props} />);
  fireEvent.click(screen.getByRole("button", { name: /Import/ }));
  const box = screen.getByRole("dialog").querySelector("textarea")!;
  const about = screen.getByRole("dialog").textContent;
  fireEvent.change(box, { target: { value: text } });
  fireEvent.click([...screen.getByRole("dialog").querySelectorAll("button")].find((b) => b.textContent!.trim() === "Import")!);
  return { ref, about };
}

it("the host's reader takes text that is not JSON", () => {
  const parseText = vi.fn(() => SPEC);
  const { ref, about } = paste("version: 1", { parseText });
  expect(parseText).toHaveBeenCalledWith("version: 1");
  expect(ref.current!.getDocument()).toEqual(SPEC);
  expect(about).toContain("YAML or JSON");
});

it("without one it says that it takes JSON, and keeps the parser's own words for the console", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { about } = paste("version: 1");
  expect(about).toContain("as JSON");
  expect(screen.getByRole("dialog").textContent).toContain("This text is not valid JSON. Nothing was imported.");
  expect(screen.getByRole("dialog").textContent).not.toMatch(/Unexpected token/);
  expect(warn).toHaveBeenCalled();
});
