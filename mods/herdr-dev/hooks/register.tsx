// The mod's commands, loops and panes:
//   /dev-build start | stop | status  the build loop: works the next ready item
//   /dev-pick start | stop | status   the picker: moves the next safe item to ready
//
// The engine rule: a hook's $ may only be spelled $.noun.method(...) where it is called. So each
// hook builds its own plain `prims` and `publish` from $ and hands only those on.

import { atom, read, update } from "claude-code";
import type { Register } from "claude-code";
import { armTimer, errorMessage, loadLoop, loadProject, projectIo, runOnce, startLoop, statusText, stopLoop } from "../src/loop";
import { armPickTimer, pickStatusText, runPickOnce, startPick, stopPick, type PickTickResult } from "../src/pick";
import { tickStatus } from "../src/status";
import type { Notice, Prims, ScriptResult, TickResult } from "../src/types";

// Each hook builds its own prims from its $ (the engine does not allow passing $ to helpers).
// The scripts run with a watchdog: a run still going after timeoutMs is stopped, which kills the
// child, and is reported as timed out.
const BUILD_PANE = "dev-build";
const PICK_PANE = "dev-pick";

const notices = atom({ plugin: "herdr-dev", key: "notices" } as const, [], { shape: "notices-1" });
const status = atom({ plugin: "herdr-dev", key: "status" } as const, "", { shape: "status-1" });
const pickNotices = atom({ plugin: "herdr-dev", key: "pickNotices" } as const, [], { shape: "pick-notices-1" });
const pickStatus = atom({ plugin: "herdr-dev", key: "pickStatus" } as const, "", { shape: "pick-status-1" });

export const register: Register = on => {
  on("session.start", async ($, e, next) => {
    const prims: Prims = {
    exists: p => $.fs.exists(p),
    read: p => $.fs.read(p),
    write: (p, text) => $.fs.write(p, text),
    list: async p => (await $.fs.list(p)).map((f: { name: string }) => ({ name: f.name })),
    env: {
      devStateDir: () => $.env.get("HERDR_DEV_STATE_DIR"),
      xdgStateHome: () => $.env.get("XDG_STATE_HOME"),
      home: () => $.env.get("HOME"),
      panePane: () => $.env.get("HERDR_PANE_ID"),
    },
    run: (argv, timeoutMs) => $.process.run(argv, { timeoutMs }),
    spawn: async (argv, opts): Promise<ScriptResult> => {
      const stream = $.process.spawn({ argv, cwd: opts.cwd, env: opts.env });
      let stdout = "";
      let stderr = "";
      let exitCode: number | null = null;
      let timedOut = false;
      let timer: { cancel: () => void } | undefined;
      const watchdog = new Promise<{ timeout: true }>(resolve => {
        timer = $.clock.after(opts.timeoutMs, () => resolve({ timeout: true }));
      });
      try {
        while (true) {
          const step: any = await Promise.race([stream.next(), watchdog]);
          if ("timeout" in step) {
            timedOut = true;
            await stream.return?.({ code: null, signal: "SIGTERM" });
            break;
          }
          if (step.done) {
            exitCode = step.value?.code ?? null;
            break;
          }
          if (step.value.stream === "stderr") stderr += step.value.text;
          else stdout += step.value.text;
        }
      } finally {
        timer?.cancel();
      }
      return { exitCode: timedOut ? null : exitCode, stdout, stderr, timedOut };
    },
    pluginRoot: () => $.plugin.root,
    every: (ms, fn) => {
      const timer = $.clock.every(ms, fn);
      return () => timer.cancel();
    },
    after: (ms, fn) => {
      const timer = $.clock.after(ms, fn);
      return () => timer.cancel();
    },
    };
    const publish = async (result: TickResult) => {
      await update($, status, () => tickStatus(result.outcome, Date.now(), result.nextInSeconds));
      await update($, notices, () => result.notices);
      for (const n of result.newNotices) $.ui.toast(`dev-build: ${n.text}`);
    };
    const publishPick = async (result: PickTickResult) => {
      await update($, pickStatus, () => tickStatus(result.outcome, Date.now(), result.nextInSeconds));
      await update($, pickNotices, () => result.notices);
      for (const n of result.newNotices) $.ui.toast(`dev-pick: ${n.text}`);
    };

    await $.command.register({
      name: "dev-build",
      description: "Start, stop or inspect the build loop: /dev-build start | stop | status",
    });
    await $.command.register({
      name: "dev-pick",
      description: "Start, stop or inspect the picker: /dev-pick start | stop | status",
    });

    // Loops that were running for this session's repo resume from their files.
    try {
      const project = await loadProject(prims);
      if (project) {
        const io = projectIo(prims, project);
        if ((await loadLoop(io)).running) {
          armTimer(prims, project.intervalSeconds, publish);
          void runOnce(prims, publish);
        }
        const pickState = await io.readJson<{ running: boolean }>("pick.json");
        if (pickState?.running) {
          armPickTimer(prims, project.pickIntervalSeconds, publishPick);
          void runPickOnce(prims, publishPick);
        }
      }
    } catch {
      // Nothing to resume.
    }
    return next(e);
  });

  on("command.run", { command: "dev-build" }, async ($, e) => {
    const prims: Prims = {
    exists: p => $.fs.exists(p),
    read: p => $.fs.read(p),
    write: (p, text) => $.fs.write(p, text),
    list: async p => (await $.fs.list(p)).map((f: { name: string }) => ({ name: f.name })),
    env: {
      devStateDir: () => $.env.get("HERDR_DEV_STATE_DIR"),
      xdgStateHome: () => $.env.get("XDG_STATE_HOME"),
      home: () => $.env.get("HOME"),
      panePane: () => $.env.get("HERDR_PANE_ID"),
    },
    run: (argv, timeoutMs) => $.process.run(argv, { timeoutMs }),
    spawn: async (argv, opts): Promise<ScriptResult> => {
      const stream = $.process.spawn({ argv, cwd: opts.cwd, env: opts.env });
      let stdout = "";
      let stderr = "";
      let exitCode: number | null = null;
      let timedOut = false;
      let timer: { cancel: () => void } | undefined;
      const watchdog = new Promise<{ timeout: true }>(resolve => {
        timer = $.clock.after(opts.timeoutMs, () => resolve({ timeout: true }));
      });
      try {
        while (true) {
          const step: any = await Promise.race([stream.next(), watchdog]);
          if ("timeout" in step) {
            timedOut = true;
            await stream.return?.({ code: null, signal: "SIGTERM" });
            break;
          }
          if (step.done) {
            exitCode = step.value?.code ?? null;
            break;
          }
          if (step.value.stream === "stderr") stderr += step.value.text;
          else stdout += step.value.text;
        }
      } finally {
        timer?.cancel();
      }
      return { exitCode: timedOut ? null : exitCode, stdout, stderr, timedOut };
    },
    pluginRoot: () => $.plugin.root,
    every: (ms, fn) => {
      const timer = $.clock.every(ms, fn);
      return () => timer.cancel();
    },
    after: (ms, fn) => {
      const timer = $.clock.after(ms, fn);
      return () => timer.cancel();
    },
    };
    const publish = async (result: TickResult) => {
      await update($, status, () => tickStatus(result.outcome, Date.now(), result.nextInSeconds));
      await update($, notices, () => result.notices);
      for (const n of result.newNotices) $.ui.toast(`dev-build: ${n.text}`);
    };
    const sub = e.args.trim().split(/\s+/)[0] || "status";
    try {
      if (sub === "start") {
        void $.ui.open({ id: BUILD_PANE, title: "dev-build" });
        return { text: await startLoop(prims, publish) };
      }
      if (sub === "stop") return { text: await stopLoop(prims) };
      if (sub === "status") {
        void $.ui.open({ id: BUILD_PANE, title: "dev-build" });
        return { text: await statusText(prims) };
      }
      return { text: "usage: /dev-build start | stop | status" };
    } catch (err) {
      return { text: `dev-build: ${errorMessage(err)}` };
    }
  });

  on("command.run", { command: "dev-pick" }, async ($, e) => {
    const prims: Prims = {
    exists: p => $.fs.exists(p),
    read: p => $.fs.read(p),
    write: (p, text) => $.fs.write(p, text),
    list: async p => (await $.fs.list(p)).map((f: { name: string }) => ({ name: f.name })),
    env: {
      devStateDir: () => $.env.get("HERDR_DEV_STATE_DIR"),
      xdgStateHome: () => $.env.get("XDG_STATE_HOME"),
      home: () => $.env.get("HOME"),
      panePane: () => $.env.get("HERDR_PANE_ID"),
    },
    run: (argv, timeoutMs) => $.process.run(argv, { timeoutMs }),
    spawn: async (argv, opts): Promise<ScriptResult> => {
      const stream = $.process.spawn({ argv, cwd: opts.cwd, env: opts.env });
      let stdout = "";
      let stderr = "";
      let exitCode: number | null = null;
      let timedOut = false;
      let timer: { cancel: () => void } | undefined;
      const watchdog = new Promise<{ timeout: true }>(resolve => {
        timer = $.clock.after(opts.timeoutMs, () => resolve({ timeout: true }));
      });
      try {
        while (true) {
          const step: any = await Promise.race([stream.next(), watchdog]);
          if ("timeout" in step) {
            timedOut = true;
            await stream.return?.({ code: null, signal: "SIGTERM" });
            break;
          }
          if (step.done) {
            exitCode = step.value?.code ?? null;
            break;
          }
          if (step.value.stream === "stderr") stderr += step.value.text;
          else stdout += step.value.text;
        }
      } finally {
        timer?.cancel();
      }
      return { exitCode: timedOut ? null : exitCode, stdout, stderr, timedOut };
    },
    pluginRoot: () => $.plugin.root,
    every: (ms, fn) => {
      const timer = $.clock.every(ms, fn);
      return () => timer.cancel();
    },
    after: (ms, fn) => {
      const timer = $.clock.after(ms, fn);
      return () => timer.cancel();
    },
    };
    const publish = async (result: PickTickResult) => {
      await update($, pickStatus, () => tickStatus(result.outcome, Date.now(), result.nextInSeconds));
      await update($, pickNotices, () => result.notices);
      for (const n of result.newNotices) $.ui.toast(`dev-pick: ${n.text}`);
    };
    const sub = e.args.trim().split(/\s+/)[0] || "status";
    try {
      if (sub === "start") {
        void $.ui.open({ id: PICK_PANE, title: "dev-pick" });
        return { text: await startPick(prims, publish) };
      }
      if (sub === "stop") return { text: await stopPick(prims) };
      if (sub === "status") {
        void $.ui.open({ id: PICK_PANE, title: "dev-pick" });
        return { text: await pickStatusText(prims) };
      }
      return { text: "usage: /dev-pick start | stop | status" };
    } catch (err) {
      return { text: `dev-pick: ${errorMessage(err)}` };
    }
  });

  on("ui.render", { component: "Pane", requestId: BUILD_PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e);
    const list: Notice[] = await read($, notices);
    const line = await read($, status);
    return (
      <Box flexDirection="column">
        {(line || "dev-build is not running. Run /dev-build start.").split("\n").map(l => (
          <Text>{l}</Text>
        ))}
        {list.length === 0 && <Text dimColor>No conflicts or mismatches.</Text>}
        {list.map(n => (
          <Text dimColor={n.kind === "info"}>
            {n.kind}: {n.text}
          </Text>
        ))}
      </Box>
    );
  });

  on("ui.render", { component: "Pane", requestId: PICK_PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e);
    const list: Notice[] = await read($, pickNotices);
    const line = await read($, pickStatus);
    return (
      <Box flexDirection="column">
        {(line || "dev-pick is not running. Run /dev-pick start.").split("\n").map(l => (
          <Text>{l}</Text>
        ))}
        {list.map(n => (
          <Text dimColor={n.kind === "info"}>
            {n.kind}: {n.text}
          </Text>
        ))}
      </Box>
    );
  });
};
