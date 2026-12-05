import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BarList, HeroStat, SegmentedBar, TaskGraph, layoutTasks, placeNodes } from "./charts";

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

describe("lanes", () => {
  const lt = (id: string, lane: string, deps: string[] = []) => ({ id, title: id, status: "pending", dependencies: deps, lane });
  const lanes = [{ key: "a", label: "A" }, { key: "b", label: "B" }];

  it("stacks lanes vertically, shares columns, and skips empty lanes", () => {
    const placed = placeNodes([lt("x", "a"), lt("y", "b", ["x"]), lt("z", "a", ["x"])], lanes);
    expect(placed.bands.map((b) => b.lane.key)).toEqual(["a", "b"]);
    expect(placed.bands[1].y).toBeGreaterThan(placed.bands[0].y);
    expect(placed.pos.get("y")!.x).toBe(placed.pos.get("z")!.x); // same dependency level, same column
    expect(placed.pos.get("y")!.y).toBeGreaterThan(placed.pos.get("z")!.y); // lane b sits below lane a
    expect(placeNodes([lt("x", "a")], lanes).bands).toHaveLength(1);
  });

  it("falls back to the plain layout with fewer than two lanes", () => {
    expect(placeNodes([lt("x", "a")], [lanes[0]]).bands).toEqual([]);
    expect(placeNodes([lt("x", "a")]).bands).toEqual([]);
  });
});

describe("rows inside lanes", () => {
  const rt = (id: string, row: string, deps: string[] = []) => ({ id, title: id, status: "pending", dependencies: deps, lane: "u", row });
  const lanes = [{ key: "u", label: "U", rows: [
    { key: "boss", name: "boss", role: "lead", commander: true, tool: "claude" as const },
    { key: "scout", name: "scout", role: "research", tool: "codex" as const },
    { key: "idle", name: "idle", tool: "agy" as const },
  ] }];

  it("gives each agent its own row, in order, with the label column reserved", () => {
    const placed = placeNodes([rt("a", "scout"), rt("b", "boss"), rt("c", "scout", ["a"])], lanes);
    expect(placed.rows.map((r) => r.row.key)).toEqual(["boss", "scout", "idle"]);
    expect(placed.labelled).toBe(true);
    expect(placed.pos.get("b")!.y).toBeLessThan(placed.pos.get("a")!.y); // boss row sits above scout row
    expect(placed.pos.get("a")!.x).toBeGreaterThan(150); // nodes start right of the label column
    expect(placed.pos.get("c")!.x).toBeGreaterThan(placed.pos.get("a")!.x); // dependency moves right
  });

  it("keeps a row for an agent with no tasks, and shows a lane even when it is the only one", () => {
    const placed = placeNodes([rt("a", "boss")], lanes);
    expect(placed.bands).toHaveLength(1);
    expect(placed.rows.find((r) => r.row.key === "idle")).toBeTruthy();
  });

  it("names the agent's role and tool in the rendered chart", () => {
    render(<TaskGraph tasks={[rt("a", "scout")]} lanes={lanes} />);
    expect(screen.getByTestId("row-scout")).toHaveTextContent("research");
    expect(screen.getByTestId("row-boss")).toHaveTextContent("COMMANDER");
    expect(screen.getByRole("list", { name: "Tools" })).toBeInTheDocument();
  });
});
