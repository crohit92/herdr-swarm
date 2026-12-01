import { describe, expect, test } from "bun:test";
import { readProjectSettings } from "./dev-lib";

const BASE = {
  AZURE_DEVOPS_ORG: "https://dev.azure.com/o",
  AZURE_DEVOPS_PROJECT: "P",
  HERDR_DEV_INTERVAL_SECONDS: "60",
  HERDR_DEV_STATE_NOT_READY: "To Do",
  HERDR_DEV_STATE_READY: "Committed",
  HERDR_DEV_STATE_IN_PROGRESS: "Doing",
  HERDR_DEV_STATE_COMPLETED: "Done",
};

describe("HERDR_DEV_AUTO_MERGE", () => {
  test("is off when the project does not set it", () => {
    expect(readProjectSettings(BASE).autoMerge).toBe(false);
  });

  test("true turns it on, in any case", () => {
    expect(readProjectSettings({ ...BASE, HERDR_DEV_AUTO_MERGE: "true" }).autoMerge).toBe(true);
    expect(readProjectSettings({ ...BASE, HERDR_DEV_AUTO_MERGE: "True" }).autoMerge).toBe(true);
  });

  test("false keeps it off", () => {
    expect(readProjectSettings({ ...BASE, HERDR_DEV_AUTO_MERGE: "false" }).autoMerge).toBe(false);
  });

  test("any other value is refused, naming the key", () => {
    expect(() => readProjectSettings({ ...BASE, HERDR_DEV_AUTO_MERGE: "yes" })).toThrow("HERDR_DEV_AUTO_MERGE must be true or false");
  });
});
