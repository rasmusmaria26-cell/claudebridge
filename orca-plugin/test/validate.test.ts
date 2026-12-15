import { describe, expect, it } from "vitest";
import { parseReviewInput, requireUuid } from "../worker/validate";
import { UUID } from "./helpers";

const code = (f: () => unknown) => {
  try {
    f();
  } catch (e: any) {
    return e.code;
  }
  return null;
};

describe("validate", () => {
  it("accepts a UUID and rejects anything else", () => {
    expect(requireUuid("taskId", UUID)).toBe(UUID);
    for (const bad of ["abc", "../etc", `${UUID}/x`, "", 5, null, undefined, `${UUID}?a=b`]) {
      expect(code(() => requireUuid("taskId", bad))).toBe("invalid_params");
    }
  });

  it("parses a valid review input", () => {
    expect(parseReviewInput({ taskId: UUID, action: "approve" })).toEqual({ taskId: UUID, action: "approve", reason: undefined, override: false });
    expect(parseReviewInput({ taskId: UUID, action: "reject", reason: "no", override: true })).toEqual({ taskId: UUID, action: "reject", reason: "no", override: true });
  });

  it("rejects unknown actions, long reasons, unknown keys and non-objects", () => {
    expect(code(() => parseReviewInput({ taskId: UUID, action: "request_review" }))).toBe("invalid_params");
    expect(code(() => parseReviewInput({ taskId: UUID, action: "approve", reason: "x".repeat(2001) }))).toBe("invalid_params");
    expect(parseReviewInput({ taskId: UUID, action: "approve", reason: "x".repeat(2000) }).reason).toHaveLength(2000);
    expect(code(() => parseReviewInput({ taskId: UUID, action: "approve", path: "/x" }))).toBe("invalid_params");
    expect(code(() => parseReviewInput({ taskId: UUID, action: "approve", override: "yes" }))).toBe("invalid_params");
    expect(code(() => parseReviewInput("nope"))).toBe("invalid_params");
    expect(code(() => parseReviewInput(null))).toBe("invalid_params");
  });
});
