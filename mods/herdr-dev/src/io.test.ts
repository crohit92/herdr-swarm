import { describe, expect, test } from "bun:test";
import { projectKey } from "./io";

describe("projectKey", () => {
  test("the key is the folder name plus a short hash of the path", () => {
    expect(projectKey("/Users/me/Projects/tic-tac-toe")).toMatch(/^tic-tac-toe-[0-9a-f]{8}$/);
  });

  test("two repos with the same folder name get different keys", () => {
    expect(projectKey("/a/api")).not.toBe(projectKey("/b/api"));
  });

  test("the same path always gives the same key", () => {
    expect(projectKey("/x/site")).toBe(projectKey("/x/site"));
  });
});
