import { describe, expect, test } from "bun:test";
import { readProjectSettings } from "./config";

const BASE = {
  AZURE_DEVOPS_ORG: "https://dev.azure.com/o",
  AZURE_DEVOPS_PROJECT: "P",
  HERDR_DEV_INTERVAL_SECONDS: "60",
  HERDR_DEV_STATE_NOT_READY: "To Do",
  HERDR_DEV_STATE_READY: "Committed",
  HERDR_DEV_STATE_IN_PROGRESS: "Doing",
  HERDR_DEV_STATE_COMPLETED: "Done",
};

describe("HERDR_DEV_AUTO_MERGE in the mod", () => {
  test("is off by default, on for true, refused for other values", () => {
    expect(readProjectSettings(BASE).autoMerge).toBe(false);
    expect(readProjectSettings({ ...BASE, HERDR_DEV_AUTO_MERGE: "TRUE" }).autoMerge).toBe(true);
    expect(() => readProjectSettings({ ...BASE, HERDR_DEV_AUTO_MERGE: "1" })).toThrow("HERDR_DEV_AUTO_MERGE must be true or false");
  });
});
