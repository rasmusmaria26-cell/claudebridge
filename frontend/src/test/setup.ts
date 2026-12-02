import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

// jsdom lacks these; the UI only uses them opportunistically.
Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
