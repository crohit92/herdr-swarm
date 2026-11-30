// .env parsing and the rules for the settings herdr-dev needs. Same rules as scripts/dev-lib.ts.

export function parseEnv(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    vars[key] = value;
  }
  return vars;
}

// The Azure state names for the four logical states. Each comes from the project's .env.
export type States = {
  notReady: string;
  ready: string;
  inProgress: string;
  completed: string;
};

export type ProjectSettings = {
  azureOrg: string;
  intervalSeconds: number;
  baseBranch: string;
  maxAttempts: number;
  maxItems: number;
  states: States;
  pickIntervalSeconds: number;
  readyBuffer: number;
};

// Throws an Error that names every missing or invalid key.
export function readProjectSettings(env: Record<string, string>): ProjectSettings {
  const errors: string[] = [];
  const interval = Number(env.HERDR_DEV_INTERVAL_SECONDS);
  if (!env.HERDR_DEV_INTERVAL_SECONDS) errors.push("HERDR_DEV_INTERVAL_SECONDS is required");
  else if (!Number.isInteger(interval) || interval < 30) errors.push("HERDR_DEV_INTERVAL_SECONDS must be an integer of at least 30");

  const maxAttempts = env.HERDR_DEV_MAX_ATTEMPTS ? Number(env.HERDR_DEV_MAX_ATTEMPTS) : 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) errors.push("HERDR_DEV_MAX_ATTEMPTS must be a positive integer");

  const maxItems = env.HERDR_DEV_MAX_ITEMS ? Number(env.HERDR_DEV_MAX_ITEMS) : 1;
  if (!Number.isInteger(maxItems) || maxItems < 1) errors.push("HERDR_DEV_MAX_ITEMS must be a positive integer");

  // Each logical state needs the name of the Azure state it maps to. No defaults.
  const stateKeys: Array<[keyof States, string]> = [
    ["notReady", "HERDR_DEV_STATE_NOT_READY"],
    ["ready", "HERDR_DEV_STATE_READY"],
    ["inProgress", "HERDR_DEV_STATE_IN_PROGRESS"],
    ["completed", "HERDR_DEV_STATE_COMPLETED"],
  ];
  const states = {} as States;
  for (const [logical, key] of stateKeys) {
    if (!env[key]) errors.push(`${key} is required (the Azure state name for ${logical})`);
    else states[logical] = env[key];
  }

  if (!env.AZURE_DEVOPS_ORG) errors.push("AZURE_DEVOPS_ORG is required");
  if (!env.AZURE_DEVOPS_PROJECT) errors.push("AZURE_DEVOPS_PROJECT is required");

  const pickIntervalSeconds = env.HERDR_DEV_PICK_INTERVAL_SECONDS ? Number(env.HERDR_DEV_PICK_INTERVAL_SECONDS) : 60;
  if (!Number.isInteger(pickIntervalSeconds) || pickIntervalSeconds < 30) {
    errors.push("HERDR_DEV_PICK_INTERVAL_SECONDS must be an integer of at least 30");
  }
  const readyBuffer = env.HERDR_DEV_READY_BUFFER ? Number(env.HERDR_DEV_READY_BUFFER) : 1;
  if (!Number.isInteger(readyBuffer) || readyBuffer < 1) errors.push("HERDR_DEV_READY_BUFFER must be a positive integer");

  if (errors.length > 0) throw new Error(errors.join("; "));
  return {
    // The check above throws when it is missing, so this is never the empty fallback.
    azureOrg: env.AZURE_DEVOPS_ORG ?? "",
    pickIntervalSeconds,
    readyBuffer,
    intervalSeconds: interval,
    baseBranch: env.HERDR_DEV_BASE_BRANCH || "main",
    maxAttempts,
    maxItems,
    states,
  };
}
