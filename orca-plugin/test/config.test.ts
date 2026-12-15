import { describe, expect, it } from "vitest";
import { validateServerUrl } from "../worker/config";

describe("validateServerUrl", () => {
  it.each(["http://example.com", "ftp://x", "https://user:pw@x.test", "https://x@evil.test", "javascript:alert(1)", "", "   ", "not a url", "http://localhost.evil.test", "http://127.0.0.1.evil.test", "file:///etc/passwd", "data:text/html,x"])("rejects %j", (input) => {
    expect(() => validateServerUrl(input)).toThrow("invalid_server_url");
  });

  it.each([
    ["http://127.0.0.1:8010", "http://127.0.0.1:8010"],
    ["http://localhost:8010", "http://localhost:8010"],
    ["https://x.onrender.com", "https://x.onrender.com"],
    ["  https://x.onrender.com/  ", "https://x.onrender.com"],
    ["https://x.test:8443", "https://x.test:8443"],
  ])("accepts %j", (input, origin) => {
    expect(validateServerUrl(input).origin).toBe(origin);
  });

  it("rejects non-strings", () => {
    expect(() => validateServerUrl(undefined as unknown as string)).toThrow("invalid_server_url");
  });
});
