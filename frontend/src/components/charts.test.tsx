import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BarList, HeroStat, SegmentedBar, TaskGraph, layoutTasks } from "./charts";

const t = (id: string, deps: string[] = [], status = "pending", title = id) => ({ id, title, status, dependencies: deps });

describe("layoutTasks", () => {
  it("puts a task one column right of its deepest dependency", () => {
    const { nodes, edges, columns, rows } = layoutTasks([t("a"), t("b"), t("c", ["a"]), t("d", ["a", "c"]), t("e", ["b"])]);
    const level = Object.fromEntries(nodes.map((n) => [n.id, n.level]));
    expect(level).toEqual({ a: 0, b: 0, c: 1, d: 2, e: 1 });
    expect(columns).toBe(3);
    expect(rows).toBe(2);
    expect(edges).toHaveLength(4);
  });

  it("numbers tasks in the order given and never overlaps two nodes in a cell", () => {
    const { nodes } = layoutTasks([t("a"), t("b"), t("c")]);
    expect(nodes.map((n) => n.index)).toEqual([1, 2, 3]);
    expect(new Set(nodes.map((n) => `${n.level}:${n.row}`)).size).toBe(3);
  });

  it("ignores dependencies on tasks that are not in the list and survives a cycle", () => {
    expect(layoutTasks([t("a", ["ghost"])]).edges).toEqual([]);
    const cyc = layoutTasks([t("a", ["b"]), t("b", ["a"])]);
    expect(cyc.nodes).toHaveLength(2);
  });
});

describe("chart components", () => {
  it("SegmentedBar names every part with its count and hides zero parts", () => {
    render(<SegmentedBar ariaLabel="Tasks by status" parts={[
      { key: "a", label: "completed", value: 3, tone: "ok" },
      { key: "b", label: "failed", value: 0, tone: "bad" },
      { key: "c", label: "running", value: 1, tone: "info" },
    ]} />);
    expect(screen.getByRole("img", { name: /Tasks by status\. completed: 3, running: 1/ })).toBeInTheDocument();
    expect(screen.queryByText("failed")).not.toBeInTheDocument();
    const legend = screen.getAllByRole("listitem");
    expect(legend).toHaveLength(2);
    expect(within(legend[0]).getByText("3")).toBeInTheDocument();
  });

  it("SegmentedBar draws nothing when there is no data", () => {
    const { container } = render(<SegmentedBar ariaLabel="x" parts={[{ key: "a", label: "a", value: 0, tone: "ok" }]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("HeroStat shows the value against its total", () => {
    render(<HeroStat value={3} of={9} label="tasks completed" />);
    expect(screen.getByText("tasks completed")).toBeInTheDocument();
    expect(screen.getByText("3", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("/ 9")).toBeInTheDocument();
  });

  it("BarList scales bars to the largest value and prints the value at the tip", () => {
    render(<BarList ariaLabel="Open tasks per agent" rows={[{ key: "a", label: "alpha", value: 4 }, { key: "b", label: "beta", value: 2 }]} />);
    const rows = within(screen.getByRole("list", { name: "Open tasks per agent" })).getAllByRole("listitem");
    expect(rows[0].querySelector("span[style]")).toHaveStyle({ width: "100%" });
    expect(rows[1].querySelector("span[style]")).toHaveStyle({ width: "50%" });
    expect(within(rows[1]).getByText("2")).toBeInTheDocument();
  });

  it("TaskGraph gives each node a text label with its status, not colour alone", () => {
    render(<TaskGraph tasks={[t("a", [], "completed", "Create data"), t("b", ["a"], "blocked", "Write rules")]} />);
    expect(screen.getByRole("img", { name: /2 tasks in 2 steps, 1 dependency/ })).toBeInTheDocument();
    expect(screen.getByLabelText("T1 Create data, completed")).toBeInTheDocument();
    expect(screen.getByLabelText("T2 Write rules, blocked")).toBeInTheDocument();
  });

  it("TaskGraph renders nothing for an empty list", () => {
    const { container } = render(<TaskGraph tasks={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
