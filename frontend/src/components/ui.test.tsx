import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { StatusPill } from "./ui";

const dots = (container: HTMLElement) => container.querySelectorAll("span[aria-hidden] > span");

describe("StatusPill dots carry state in their shape, not only colour", () => {
  it("draws a hollow dot with no pulse for an offline agent", () => {
    const { container } = render(<StatusPill status="offline" />);
    const solid = container.querySelector("span.relative.inline-flex.h-2.w-2.rounded-full");
    expect(solid?.className).toContain("border-edge");
    expect(solid?.className).not.toContain("bg-faint");
    expect(container.querySelector(".animate-ping")).toBeNull();
  });

  it("draws two staggered rings for a busy agent but one for a running task", () => {
    const busy = render(<StatusPill status="busy" />);
    expect(busy.container.querySelectorAll(".animate-ping")).toHaveLength(2);
    const running = render(<StatusPill status="running" />);
    expect(running.container.querySelectorAll(".animate-ping")).toHaveLength(1);
  });

  it("does not pulse an idle agent", () => {
    const { container } = render(<StatusPill status="idle" />);
    expect(container.querySelector(".animate-ping")).toBeNull();
    expect(dots(container).length).toBeGreaterThan(0);
  });
});
