import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import { clearResourceCache } from "../hooks/resourceCache";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  clearResourceCache();
});

// jsdom lacks these; the UI only uses them opportunistically.
Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
